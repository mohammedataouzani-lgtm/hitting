/*
 * Change le club d'un coach à tous les endroits à la fois :
 *   - coaches/{uid}.clubId et .clubName (Firestore) ;
 *   - clubClaims : verrou du nouveau club posé pour cet uid, verrous de
 *     l'ancien club (s'ils sont à cet uid) supprimés ;
 *   - fiche Coach Airtable (champ « Club »), retrouvée par son « Firebase UID » ;
 *   - versionsFicheCoach/{uid} : nouvelle version (cache des fonctions).
 * Options --prenom et --nom (facultatives) : alignent aussi firstName et
 * lastName dans coaches/{uid}. La fiche Airtable n'est pas modifiée pour eux.
 *
 * Ne supprime aucun document coaches. Ne touche pas aux boxeurs ni aux
 * événements déjà liés à l'ancien club (ils sont seulement comptés).
 *
 * Refus (rien n'est écrit) : compte Auth absent, coaches/{uid} absent, aucune
 * ou plusieurs fiches Coach pour l'uid, club introuvable dans Airtable, ou
 * nouveau club déjà réservé par un autre coach (verrou clubClaims, autre
 * document coaches, ou autre fiche liée au club dans Airtable).
 *
 * PAR DÉFAUT : ESSAI À BLANC. Le script lit tout et affiche ce qu'il ferait,
 * sans rien modifier. Ajouter --apply pour exécuter réellement. Il peut être
 * relancé : ce qui est déjà à jour n'est pas réécrit.
 * Il n'affiche jamais d'e-mail, de téléphone, de prénom ni de nom ; l'uid est
 * réduit à ses 6 premiers caractères.
 *
 * À lancer depuis Cloud Shell (console Google Cloud), avec votre propre accès
 * (pas de clé de compte de service). Les deux secrets Airtable sont lus dans
 * Secret Manager et passés au script sans être affichés :
 *   cd ~/hitting/functions && npm ci
 *   export AIRTABLE_SECRET_KEY="$(gcloud secrets versions access latest --secret=AIRTABLE_SECRET_KEY)"
 *   export AIRTABLE_BASE_ID_SECURE="$(gcloud secrets versions access latest --secret=AIRTABLE_BASE_ID_SECURE)"
 *   node scripts/changerClubCoach.js --uid <uid> --club <recXXXXXXXXXXXXXX>                  # essai à blanc
 *   node scripts/changerClubCoach.js --uid <uid> --club <recXXXXXXXXXXXXXX> --apply          # exécution réelle
 *   options : --prenom "Prénom" --nom "Nom"
 */

const crypto = require("crypto");
const telephoneCoach = require("../telephoneCoach");

const estIdAirtable = (id) => typeof id === "string" && /^rec[A-Za-z0-9]{14}$/.test(id);
const uidCourt = (uid) => String(uid || "").slice(0, 6);
const LONGUEUR_MAX_NOM = 100;

// Motifs de refus : rien n'est écrit.
const REFUS = {
  ARGUMENTS_INVALIDES: "arguments invalides (--uid, --club, --prenom, --nom)",
  COMPTE_AUTH_ABSENT: "aucun compte Firebase Auth pour cet uid",
  DOCUMENT_COACH_ABSENT: "coaches/{uid} n'existe pas",
  FICHE_COACH_ABSENTE: "aucune fiche Coach Airtable ne porte ce Firebase UID",
  FICHES_COACH_MULTIPLES: "plusieurs fiches Coach portent ce Firebase UID",
  CLUB_INTROUVABLE: "club introuvable dans la table Club",
  CLUB_RESERVE_VERROU: "nouveau club réservé par un autre uid (clubClaims)",
  CLUB_RESERVE_FIRESTORE: "nouveau club déjà rattaché à un autre coach (coaches.clubId)",
  CLUB_RESERVE_AIRTABLE: "nouveau club déjà lié à une autre fiche Coach dans Airtable",
};

class Refus extends Error {
  constructor(code) { super(code); this.code = code; }
}

const nomValide = (v) => v === undefined || (typeof v === "string" && v.trim().length > 0 && v.trim().length <= LONGUEUR_MAX_NOM);

// Lecture du club dans Airtable par formule (l'id est contrôlé par estIdAirtable) :
// un find() sur une fiche absente peut répondre 403 au lieu de 404.
async function lireClub(base, clubId, fields = ["Nom du club", "Coach"]) {
  const fiches = await base("Club").select({
    filterByFormula: `RECORD_ID() = "${clubId}"`,
    fields,
    maxRecords: 1,
  }).all();
  return fiches.find((f) => f.id === clubId) || null;
}

// Contrôles sur le nouveau club, à partir de lectures Firestore (hors ou dans la transaction).
function controlerReservation({ uid, claimNouveauSnap, autresCoachsSnap }) {
  if (claimNouveauSnap.exists && claimNouveauSnap.get("uid") !== uid) throw new Refus("CLUB_RESERVE_VERROU");
  if (autresCoachsSnap.docs.some((d) => d.id !== uid)) throw new Refus("CLUB_RESERVE_FIRESTORE");
}

// firestore, auth : firebase-admin ; base : base Airtable (SDK).
async function traiter({ firestore, auth, base, uid, clubId, prenom, nom, apply = false, log = console.log }) {
  const bilan = { apply, statut: null, refus: null, ecrituresFirestore: 0, ficheAirtableMiseAJour: false, versionEcrite: false, erreurs: 0 };
  log(apply ? "=== EXÉCUTION RÉELLE (--apply) ===" : "=== ESSAI À BLANC (rien n'est modifié) ===");

  try {
    // ── 1. Arguments ──
    if (!telephoneCoach.estUidFirebase(uid) || !estIdAirtable(clubId) || !nomValide(prenom) || !nomValide(nom)) {
      throw new Refus("ARGUMENTS_INVALIDES");
    }
    const prenomCible = prenom === undefined ? undefined : prenom.trim();
    const nomCible = nom === undefined ? undefined : nom.trim();
    log(`Coach : uid ${uidCourt(uid)}…`);

    // ── 2. Compte Auth ──
    try {
      await auth.getUser(uid);
    } catch (err) {
      if (err.code === "auth/user-not-found") throw new Refus("COMPTE_AUTH_ABSENT");
      throw err;
    }

    // ── 3. Document coaches/{uid} (jamais supprimé, seulement mis à jour) ──
    const coachRef = firestore.doc(`coaches/${uid}`);
    const coachSnap = await coachRef.get();
    if (!coachSnap.exists) throw new Refus("DOCUMENT_COACH_ABSENT");
    const clubIdFirestore = coachSnap.get("clubId") || "";
    const clubNameFirestore = coachSnap.get("clubName") || "";

    // ── 4. Fiche Coach Airtable, par Firebase UID (contrôle exact derrière la formule) ──
    const lues = await telephoneCoach.lireFichesCoachParUid(base, uid, { champs: ["Firebase UID", "Club"] });
    const fiches = lues.filter((f) => (f.fields || {})["Firebase UID"] === uid);
    if (fiches.length === 0) throw new Refus("FICHE_COACH_ABSENTE");
    if (fiches.length > 1) throw new Refus("FICHES_COACH_MULTIPLES");
    const fiche = fiches[0];
    const clubsAirtable = Array.isArray(fiche.fields.Club) ? fiche.fields.Club : [];

    // ── 5. Nouveau club ──
    const club = await lireClub(base, clubId);
    if (!club) throw new Refus("CLUB_INTROUVABLE");
    const nomNouveauClub = club.fields["Nom du club"] ? String(club.fields["Nom du club"]) : "";
    const coachsDuClub = Array.isArray(club.fields.Coach) ? club.fields.Coach : [];
    if (coachsDuClub.some((id) => id !== fiche.id)) throw new Refus("CLUB_RESERVE_AIRTABLE");

    // ── 6. Réservations Firestore du nouveau club ──
    const claimNouveauRef = firestore.doc(`clubClaims/${clubId}`);
    const autresCoachsQuery = firestore.collection("coaches").where("clubId", "==", clubId).limit(5);
    const [claimNouveauSnap, autresCoachsSnap] = await Promise.all([claimNouveauRef.get(), autresCoachsQuery.get()]);
    controlerReservation({ uid, claimNouveauSnap, autresCoachsSnap });

    // ── 7. Anciens clubs : verrous à libérer (seulement ceux de cet uid) ──
    const anciensClubs = [...new Set([clubIdFirestore, ...clubsAirtable])].filter((id) => estIdAirtable(id) && id !== clubId);
    const anciensClaims = [];
    for (const id of anciensClubs) {
      const ref = firestore.doc(`clubClaims/${id}`);
      const snap = await ref.get();
      if (!snap.exists) continue;
      if (snap.get("uid") === uid) anciensClaims.push({ id, ref });
      else log(`  ⚠️ verrou clubClaims/${id} : porté par un autre uid, laissé en place`);
    }

    // ── 8. Ce qu'il faut écrire ──
    const majCoach = {};
    if (clubIdFirestore !== clubId) majCoach.clubId = clubId;
    if (clubNameFirestore !== nomNouveauClub) majCoach.clubName = nomNouveauClub;
    if (prenomCible !== undefined && coachSnap.get("firstName") !== prenomCible) majCoach.firstName = prenomCible;
    if (nomCible !== undefined && coachSnap.get("lastName") !== nomCible) majCoach.lastName = nomCible;
    const creerClaim = !claimNouveauSnap.exists;
    const majAirtable = !(clubsAirtable.length === 1 && clubsAirtable[0] === clubId);
    const firestoreAFaire = Object.keys(majCoach).length > 0 || creerClaim || anciensClaims.length > 0;

    log(`Nouveau club : ${clubId} « ${nomNouveauClub} »`);
    log(`Firestore coaches/{uid} : club actuel ${clubIdFirestore || "(aucun)"} « ${clubNameFirestore} »`);
    log(`  clubId : ${"clubId" in majCoach ? "à changer" : "déjà à jour"}`);
    log(`  clubName : ${"clubName" in majCoach ? "à changer" : "déjà à jour"}`);
    if (prenomCible !== undefined) log(`  firstName : ${"firstName" in majCoach ? "à remplacer par la valeur de --prenom" : "déjà à jour"}`);
    if (nomCible !== undefined) log(`  lastName : ${"lastName" in majCoach ? "à remplacer par la valeur de --nom" : "déjà à jour"}`);
    log(`Verrou clubClaims/${clubId} : ${creerClaim ? "à créer pour cet uid" : "déjà à cet uid"}`);
    log(`Anciens verrous de cet uid à supprimer : ${anciensClaims.length ? anciensClaims.map((c) => c.id).join(", ") : "aucun"}`);
    log(`Fiche Coach ${fiche.id} : Club actuel ${clubsAirtable.length ? clubsAirtable.join(", ") : "(aucun)"} → ${majAirtable ? `à remplacer par ${clubId}` : "déjà à jour"}`);

    // Pour information : ce qui reste lié aux anciens clubs (non modifié).
    // Liens inverses de la table Club : « Boxeurs 5 » (Boxeurs.Liaison vers Club),
    // « Boxeurs en attente 4 » (Boxeurs en attente.Liaison vers Club),
    // « Événements » (Événements.Club organisateur).
    for (const id of anciensClubs) {
      let ancien = null;
      try { ancien = await lireClub(base, id, ["Nom du club", "Boxeurs 5", "Boxeurs en attente 4", "Événements"]); } catch (_) { /* info seulement */ }
      const n = (champ) => (ancien ? String((Array.isArray(ancien.fields[champ]) ? ancien.fields[champ] : []).length) : "?");
      const nomAncien = ancien && ancien.fields["Nom du club"] ? ` « ${ancien.fields["Nom du club"]} »` : "";
      log(`  (info) ancien club ${id}${nomAncien}, liens non modifiés : ${n("Boxeurs 5")} boxeur(s), ${n("Boxeurs en attente 4")} en attente, ${n("Événements")} événement(s)`);
    }

    if (!firestoreAFaire && !majAirtable) {
      bilan.statut = "DEJA_A_JOUR";
      log("Rien à faire : tout est déjà à jour.");
      return bilan;
    }
    if (!apply) {
      bilan.statut = "A_FAIRE";
      log("Aucun refus. Relancez avec --apply pour appliquer.");
      return bilan;
    }

    // ── 9. Écritures ──
    // a) Firestore, en une transaction qui refait les contrôles de réservation
    if (firestoreAFaire) {
      await firestore.runTransaction(async (tx) => {
        const [claimSnap, autresSnap, coachTxSnap, ...anciensSnaps] = await Promise.all([
          tx.get(claimNouveauRef), tx.get(autresCoachsQuery), tx.get(coachRef), ...anciensClaims.map((c) => tx.get(c.ref)),
        ]);
        if (!coachTxSnap.exists) throw new Refus("DOCUMENT_COACH_ABSENT");
        controlerReservation({ uid, claimNouveauSnap: claimSnap, autresCoachsSnap: autresSnap });
        const maintenant = new Date().toISOString();
        if (!claimSnap.exists) tx.set(claimNouveauRef, { uid, createdAt: maintenant, source: "changerClubCoach" });
        if (Object.keys(majCoach).length > 0) tx.update(coachRef, { ...majCoach, clubModifieLe: maintenant });
        anciensClaims.forEach((c, i) => {
          if (anciensSnaps[i].exists && anciensSnaps[i].get("uid") === uid) tx.delete(c.ref);
        });
      });
      bilan.ecrituresFirestore = 1;
      log("✅ Firestore mis à jour (coaches/{uid} et clubClaims).");
    }

    // b) Fiche Coach Airtable
    if (majAirtable) {
      try {
        await base("Coach").update(fiche.id, { Club: [clubId] });
        bilan.ficheAirtableMiseAJour = true;
        log("✅ Fiche Coach Airtable mise à jour.");
      } catch (err) {
        bilan.erreurs++;
        log(`❌ Fiche Coach Airtable non mise à jour (${err.statusCode || err.code || "erreur"}) : relancez le script.`);
      }
    }

    // c) Cache de la fiche Coach des fonctions (voir invaliderFicheCoach)
    try {
      await firestore.doc(`versionsFicheCoach/${uid}`).set({ version: crypto.randomUUID() });
      bilan.versionEcrite = true;
    } catch (_) {
      log("⚠️ versionsFicheCoach non mise à jour : l'ancienne fiche peut rester en cache 60 s.");
    }

    bilan.statut = bilan.erreurs ? "INCOMPLET" : "FAIT";
    log(bilan.erreurs ? "Terminé avec une erreur." : "Terminé.");
    return bilan;
  } catch (err) {
    if (!(err instanceof Refus)) throw err;
    bilan.statut = "REFUS";
    bilan.refus = err.code;
    log(`⛔ Refus : ${REFUS[err.code]} (${err.code}). Rien n'a été écrit.`);
    return bilan;
  }
}

// --uid X ou --uid=X
function lireArgument(argv, nom) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === `--${nom}`) return argv[i + 1];
    if (argv[i].startsWith(`--${nom}=`)) return argv[i].slice(nom.length + 3);
  }
  return undefined;
}

module.exports = { traiter, lireArgument, REFUS };

if (require.main === module) {
  const argv = process.argv.slice(2);
  const options = {
    uid: lireArgument(argv, "uid"),
    clubId: lireArgument(argv, "club"),
    prenom: lireArgument(argv, "prenom"),
    nom: lireArgument(argv, "nom"),
    apply: argv.includes("--apply"),
  };
  if (!process.env.AIRTABLE_SECRET_KEY || !process.env.AIRTABLE_BASE_ID_SECURE) {
    console.error("Secrets Airtable absents : voir les deux lignes « export » en tête du script.");
    process.exit(2);
  }
  const admin = require("firebase-admin");
  const Airtable = require("airtable");
  admin.initializeApp({ projectId: "hitting-23de9" });
  const base = new Airtable({ apiKey: process.env.AIRTABLE_SECRET_KEY, requestTimeout: 15000 }).base(process.env.AIRTABLE_BASE_ID_SECURE);
  traiter({ firestore: admin.firestore(), auth: admin.auth(), base, ...options })
    .then((bilan) => process.exit(bilan.statut === "REFUS" ? 3 : bilan.erreurs ? 1 : 0))
    // Le message d'erreur n'est pas affiché : il pourrait contenir une donnée personnelle
    .catch((err) => { console.error(`❌ Arrêt (${err.code || err.statusCode || "erreur"}) : vérifiez vos droits et les secrets.`); process.exit(1); });
}
