/*
 * Migration des demandes de match (n° 11 de AUDIT.md, étape A7) : remplit les
 * liens « Coach demandeur » et « Coach destinataire » de la table
 * Demandedematch à partir des anciens champs « Email Coach 1 » et
 * « Email coach 2 ». Ne crée ni ne supprime rien ; ne touche qu'à ces deux
 * liens, et seulement quand ils sont vides.
 *
 * Un lien n'est rempli que si une seule fiche Coach porte l'e-mail (sans tenir
 * compte des majuscules ni des espaces). Un lien déjà rempli n'est jamais
 * modifié, même s'il ne correspond pas à l'e-mail (il est seulement compté).
 * Les demandes non reliées restent visibles : le serveur se sert alors de
 * l'e-mail. Les recherches « UID coach … » des tables Demandedematch et
 * Résultats se remplissent seules dès que le lien existe.
 *
 * PAR DÉFAUT : ESSAI À BLANC. Le script lit tout et affiche ce qu'il ferait,
 * sans rien modifier. Ajouter --apply pour exécuter réellement.
 * Il n'affiche jamais un e-mail ni un identifiant : seulement des nombres.
 *
 * À lancer depuis Cloud Shell (console Google Cloud), avec votre propre accès,
 * APRÈS le déploiement des fonctions de l'étape A7 (sinon une demande créée
 * entre-temps par l'ancien code ne serait pas reliée ; relancer le script
 * suffit alors). Les deux secrets Airtable sont lus dans Secret Manager et
 * passés au script sans être affichés :
 *   git clone <dépôt> hitting && cd hitting/functions && npm ci
 *   export AIRTABLE_SECRET_KEY="$(gcloud secrets versions access latest --secret=AIRTABLE_SECRET_KEY)"
 *   export AIRTABLE_BASE_ID_SECURE="$(gcloud secrets versions access latest --secret=AIRTABLE_BASE_ID_SECURE)"
 *   node scripts/migrationDemandesCoach.js            # essai à blanc
 *   node scripts/migrationDemandesCoach.js --apply    # exécution réelle
 */

const { DEMANDE, RESULTAT, texte, emailDe } = require("../coachsDemandes");

const TAILLE_LOT = 10;               // maximum d'Airtable par requête de mise à jour
const PAUSE_ENTRE_LOTS_MS = 250;     // 4 requêtes par seconde au plus (limite Airtable : 5)
const COTES = [["demandeur", DEMANDE.demandeur], ["destinataire", DEMANDE.destinataire]];

// base : base Airtable (SDK).
async function traiter({ base, apply = false, log = console.log, pause = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const bilan = {
    apply,
    demandes: 0,
    dejaReliees: 0,
    aRelier: { demandeur: 0, destinataire: 0 },
    sansEmail: 0,
    emailSansFiche: 0,
    emailAmbigu: 0,
    lienDifferentDeEmail: 0,
    demandesAModifier: 0,
    demandesModifiees: 0,
    erreurs: 0,
    resultats: 0,
    resultatsSansUid: { A: 0, B: 0 },
  };
  log(apply ? "=== EXÉCUTION RÉELLE (--apply) ===" : "=== ESSAI À BLANC (rien n'est modifié) ===");

  // 1. Fiches Coach par e-mail (une lecture, un seul champ)
  const fichesParEmail = new Map();
  const fiches = await base("Coach").select({ fields: ["Email"] }).all();
  for (const fiche of fiches) {
    const email = emailDe((fiche.fields || {}).Email);
    if (!email) continue;
    if (!fichesParEmail.has(email)) fichesParEmail.set(email, []);
    fichesParEmail.get(email).push(fiche.id);
  }

  // 2. Demandes (une lecture, champs limités)
  const demandes = await base("Demandedematch").select({
    fields: [DEMANDE.demandeur.email, DEMANDE.destinataire.email, DEMANDE.demandeur.lien, DEMANDE.destinataire.lien],
  }).all();
  bilan.demandes = demandes.length;

  // 3. Liens à remplir
  const aEcrire = [];
  for (const demande of demandes) {
    const f = demande.fields || {};
    const champs = {};
    let complete = true;
    for (const [nom, cote] of COTES) {
      const lien = texte(f[cote.lien]);
      const email = emailDe(f[cote.email]);
      const candidats = email ? (fichesParEmail.get(email) || []) : [];
      if (lien) {
        if (candidats.length === 1 && candidats[0] !== lien) bilan.lienDifferentDeEmail++;
        continue;
      }
      complete = false;
      if (!email) { bilan.sansEmail++; continue; }
      if (candidats.length === 0) { bilan.emailSansFiche++; continue; }
      if (candidats.length > 1) { bilan.emailAmbigu++; continue; }
      champs[cote.lien] = [candidats[0]];
      bilan.aRelier[nom]++;
    }
    if (complete) bilan.dejaReliees++;
    if (Object.keys(champs).length > 0) aEcrire.push({ id: demande.id, fields: champs });
  }
  bilan.demandesAModifier = aEcrire.length;

  // 4. Écritures (--apply seulement), par lots de 10
  if (apply) {
    for (let i = 0; i < aEcrire.length; i += TAILLE_LOT) {
      const lot = aEcrire.slice(i, i + TAILLE_LOT);
      try {
        await base("Demandedematch").update(lot);
        bilan.demandesModifiees += lot.length;
      } catch (err) {
        bilan.erreurs += lot.length;
      }
      await pause(PAUSE_ENTRE_LOTS_MS);
    }
  }

  // 5. Contrôle : résultats dont un côté n'a pas encore d'UID (lu après les
  //    écritures ; ces champs se remplissent seuls, Airtable peut prendre
  //    quelques secondes)
  const resultats = await base("Résultats").select({ fields: [RESULTAT.A.uid, RESULTAT.B.uid] }).all();
  bilan.resultats = resultats.length;
  for (const r of resultats) {
    const f = r.fields || {};
    if (!texte(f[RESULTAT.A.uid])) bilan.resultatsSansUid.A++;
    if (!texte(f[RESULTAT.B.uid])) bilan.resultatsSansUid.B++;
  }

  log(`Demandes de match : ${bilan.demandes}`);
  log(`  déjà reliées des deux côtés : ${bilan.dejaReliees}`);
  log(`  côtés à relier : demandeur ${bilan.aRelier.demandeur}, destinataire ${bilan.aRelier.destinataire}`);
  log(`  côtés impossibles à relier : sans e-mail ${bilan.sansEmail}, e-mail sans fiche Coach ${bilan.emailSansFiche}, e-mail porté par plusieurs fiches ${bilan.emailAmbigu}`);
  log(`  liens déjà remplis qui ne correspondent pas à l'e-mail (non modifiés) : ${bilan.lienDifferentDeEmail}`);
  log(`Demandes à mettre à jour : ${bilan.demandesAModifier}`);
  if (apply) log(`Demandes mises à jour : ${bilan.demandesModifiees}, erreurs : ${bilan.erreurs}`);
  else if (bilan.demandesAModifier > 0) log("Relancez avec --apply pour les mettre à jour.");
  log(`Résultats : ${bilan.resultats} (sans UID coach A : ${bilan.resultatsSansUid.A}, sans UID coach B : ${bilan.resultatsSansUid.B})`);
  return bilan;
}

module.exports = { traiter };

if (require.main === module) {
  const apply = process.argv.includes("--apply");
  if (!process.env.AIRTABLE_SECRET_KEY || !process.env.AIRTABLE_BASE_ID_SECURE) {
    console.error("Secrets Airtable absents : voir les deux lignes « export » en tête du script.");
    process.exit(2);
  }
  const Airtable = require("airtable");
  const base = new Airtable({ apiKey: process.env.AIRTABLE_SECRET_KEY, requestTimeout: 15000 }).base(process.env.AIRTABLE_BASE_ID_SECURE);
  traiter({ base, apply })
    .then((bilan) => process.exit(bilan.erreurs ? 1 : 0))
    // Le message d'erreur n'est pas affiché : il pourrait contenir une donnée personnelle
    .catch((err) => { console.error(`❌ Arrêt (${err.code || err.statusCode || "erreur"}) : vérifiez les secrets Airtable.`); process.exit(1); });
}
