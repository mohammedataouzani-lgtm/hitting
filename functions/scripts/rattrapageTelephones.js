/*
 * Rattrapage des téléphones (n° 23 de AUDIT.md) : reporte dans la fiche Coach
 * Airtable le numéro enregistré dans Firestore (coaches/{uid}.telephone),
 * pour les numéros modifiés dans l'app avant le déploiement de
 * syncTelephoneCoach. Ne crée ni ne supprime rien ; ne touche qu'au champ
 * « Téléphone » de la table Coach.
 *
 * Mêmes règles que syncTelephoneCoach : numéro au bon format, compte Auth à
 * l'e-mail vérifié, fiche retrouvée par son « Firebase UID ».
 *
 * PAR DÉFAUT : ESSAI À BLANC. Le script lit tout et affiche ce qu'il ferait,
 * sans rien modifier. Ajouter --apply pour exécuter réellement.
 * Il n'affiche jamais un numéro, un e-mail ni un uid : seulement des nombres.
 *
 * À lancer depuis Cloud Shell (console Google Cloud), avec votre propre accès.
 * Les deux secrets Airtable sont lus dans Secret Manager et passés au script
 * sans être affichés :
 *   git clone <dépôt> hitting && cd hitting/functions && npm ci
 *   export AIRTABLE_SECRET_KEY="$(gcloud secrets versions access latest --secret=AIRTABLE_SECRET_KEY)"
 *   export AIRTABLE_BASE_ID_SECURE="$(gcloud secrets versions access latest --secret=AIRTABLE_BASE_ID_SECURE)"
 *   node scripts/rattrapageTelephones.js            # essai à blanc
 *   node scripts/rattrapageTelephones.js --apply    # exécution réelle
 */

const crypto = require("crypto");
const telephoneCoach = require("../telephoneCoach");

const PAUSE_ENTRE_ECRITURES_MS = 250; // 4 écritures par seconde au plus (limite Airtable : 5)

// firestore, auth : firebase-admin ; base : base Airtable (SDK).
async function traiter({ firestore, auth, base, apply = false, log = console.log, pause = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const bilan = {
    apply,
    coachs: 0,
    formatInvalide: 0,
    compteAbsentOuNonVerifie: 0,
    sansFiche: 0,
    fichesAmbigues: 0,
    dejaAJour: 0,
    aMettreAJour: 0,
    misAJour: 0,
    erreurs: 0,
  };
  log(apply ? "=== EXÉCUTION RÉELLE (--apply) ===" : "=== ESSAI À BLANC (rien n'est modifié) ===");

  // 1. Coachs dans Firestore
  const snap = await firestore.collection("coaches").get();
  const coachs = [];
  snap.forEach((doc) => coachs.push({ uid: doc.id, telephone: doc.get("telephone") }));
  bilan.coachs = coachs.length;

  // 2. Comptes Auth, par lots de 100
  const comptes = new Map();
  for (let i = 0; i < coachs.length; i += 100) {
    const lot = coachs.slice(i, i + 100).map((c) => ({ uid: c.uid }));
    const res = await auth.getUsers(lot);
    for (const u of res.users) comptes.set(u.uid, u);
  }

  // 3. Fiches Coach (une seule lecture de la table, champs limités)
  const fichesParUid = new Map();
  const fiches = await base("Coach").select({ fields: ["Email", "Firebase UID", "Téléphone"] }).all();
  for (const f of fiches) {
    const uid = (f.fields || {})["Firebase UID"];
    if (!uid) continue;
    if (!fichesParUid.has(uid)) fichesParUid.set(uid, []);
    fichesParUid.get(uid).push(f);
  }

  // 4. Ce qu'il faut écrire
  const aEcrire = [];
  for (const c of coachs) {
    const tel = telephoneCoach.normaliserTelephone(c.telephone);
    if (!tel.valide) { bilan.formatInvalide++; continue; }
    const compte = comptes.get(c.uid);
    if (!compte || !compte.emailVerified) { bilan.compteAbsentOuNonVerifie++; continue; }
    const choix = telephoneCoach.choisirFicheCoach(fichesParUid.get(c.uid) || [], c.uid, compte.email);
    if (!choix.fiche) {
      if (choix.raison === "FICHES_AMBIGUES") bilan.fichesAmbigues++; else bilan.sansFiche++;
      continue;
    }
    if (telephoneCoach.telephonesEgaux((choix.fiche.fields || {})["Téléphone"], tel.valeur)) { bilan.dejaAJour++; continue; }
    aEcrire.push({ uid: c.uid, ficheId: choix.fiche.id, valeur: tel.valeur });
  }
  bilan.aMettreAJour = aEcrire.length;

  // 5. Écritures (--apply seulement), une à une
  if (apply) {
    for (const e of aEcrire) {
      try {
        await base("Coach").update(e.ficheId, { "Téléphone": telephoneCoach.valeurAirtable(e.valeur) });
        bilan.misAJour++;
        // Cache de la fiche Coach des fonctions (voir invaliderFicheCoach)
        try { await firestore.doc(`versionsFicheCoach/${e.uid}`).set({ version: crypto.randomUUID() }); } catch (_) { /* le cache expire seul en 60 s */ }
      } catch (err) {
        bilan.erreurs++;
      }
      await pause(PAUSE_ENTRE_ECRITURES_MS);
    }
  }

  log(`Coachs dans Firestore : ${bilan.coachs}`);
  log(`  numéro au format refusé : ${bilan.formatInvalide}`);
  log(`  compte Auth absent ou e-mail non vérifié : ${bilan.compteAbsentOuNonVerifie}`);
  log(`  sans fiche Coach (Firebase UID) : ${bilan.sansFiche}`);
  log(`  plusieurs fiches, aucune à l'e-mail du compte : ${bilan.fichesAmbigues}`);
  log(`  fiche déjà à jour : ${bilan.dejaAJour}`);
  log(`Fiches Coach à mettre à jour : ${bilan.aMettreAJour}`);
  if (apply) log(`Fiches mises à jour : ${bilan.misAJour}, erreurs : ${bilan.erreurs}`);
  else if (bilan.aMettreAJour > 0) log("Relancez avec --apply pour les mettre à jour.");
  return bilan;
}

module.exports = { traiter };

if (require.main === module) {
  const apply = process.argv.includes("--apply");
  if (!process.env.AIRTABLE_SECRET_KEY || !process.env.AIRTABLE_BASE_ID_SECURE) {
    console.error("Secrets Airtable absents : voir les deux lignes « export » en tête du script.");
    process.exit(2);
  }
  const admin = require("firebase-admin");
  const Airtable = require("airtable");
  admin.initializeApp({ projectId: "hitting-23de9" });
  const base = new Airtable({ apiKey: process.env.AIRTABLE_SECRET_KEY, requestTimeout: 15000 }).base(process.env.AIRTABLE_BASE_ID_SECURE);
  traiter({ firestore: admin.firestore(), auth: admin.auth(), base, apply })
    .then((bilan) => process.exit(bilan.erreurs ? 1 : 0))
    // Le message d'erreur n'est pas affiché : il pourrait contenir une donnée personnelle
    .catch((err) => { console.error(`❌ Arrêt (${err.code || err.statusCode || "erreur"}) : vérifiez vos droits et les secrets.`); process.exit(1); });
}
