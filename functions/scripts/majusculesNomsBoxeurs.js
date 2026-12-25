/*
 * MISE À JOUR DES NOMS DES BOXEURS EXISTANTS : nom de famille en majuscules,
 * prénom avec une majuscule après chaque espace et trait d'union (« Jean-Pierre »),
 * espaces en trop retirés. Même règle que l'app (app/utils/boxeur.js).
 *
 * Tables : « Boxeurs » (Nom du boxeur, Prénom) et « Boxeurs en attente » (Nom, Prénom).
 * Par défaut : DRY-RUN, aucune écriture. Écriture seulement avec --apply.
 * N'affiche ni nom, ni prénom, ni e-mail : seulement des identifiants rec… et des nombres.
 * Aucune automatisation Airtable ne surveille ces champs : aucun e-mail ne part.
 *
 * Cloud Shell, avec votre propre accès (le clone doit contenir app/ et functions/) :
 *   cd ~/hitting/functions && npm ci
 *   export AIRTABLE_SECRET_KEY="$(gcloud secrets versions access latest --secret=AIRTABLE_SECRET_KEY)"
 *   export AIRTABLE_BASE_ID_SECURE="$(gcloud secrets versions access latest --secret=AIRTABLE_BASE_ID_SECURE)"
 *   node scripts/majusculesNomsBoxeurs.js            # dry-run
 *   (instantané de la base Airtable, puis)
 *   node scripts/majusculesNomsBoxeurs.js --apply    # écriture, puis relecture
 * Relancé après --apply, le dry-run doit indiquer 0 fiche à modifier.
 */
const Airtable = require("airtable");
const { prenomFormate, nomEnMajuscules } = require("../../app/utils/boxeur");

const APPLIQUER = process.argv.includes("--apply");
const TAILLE_LOT = 10; // maximum Airtable par requête
const PAUSE_MS = 250; // reste sous 5 requêtes par seconde

const TABLES = [
  { table: "Boxeurs", champNom: "Nom du boxeur", champPrenom: "Prénom" },
  { table: "Boxeurs en attente", champNom: "Nom", champPrenom: "Prénom" },
];

// Lettres (accents compris), espace, trait d'union, apostrophes et point.
// Au-delà (chiffres, symboles…), la fiche est signalée et laissée telle quelle.
const ATTENDU = /^[\p{L}\p{M} .'’-]*$/u;

const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const texte = (v) => (v == null ? "" : String(v));
// Erreur Airtable sans son message (il pourrait citer une valeur)
const resumeErreur = (e) => `${e && e.statusCode ? e.statusCode : "?"} ${e && e.error ? e.error : (e && e.name) || "erreur"}`;

// Champs à écrire pour une fiche (seulement ceux qui changent), ou null.
function changements(fields, t) {
  const nom = texte(fields[t.champNom]);
  const prenom = texte(fields[t.champPrenom]);
  const nouveaux = {};
  const nouveauNom = nomEnMajuscules(nom);
  const nouveauPrenom = prenomFormate(prenom);
  if (nouveauNom !== nom) nouveaux[t.champNom] = nouveauNom;
  if (nouveauPrenom !== prenom) nouveaux[t.champPrenom] = nouveauPrenom;
  return Object.keys(nouveaux).length ? nouveaux : null;
}

async function analyser(base, t) {
  const records = await base(t.table).select({ fields: [t.champNom, t.champPrenom] }).all();
  const stats = { lues: records.length, conformes: 0, nomsAChanger: 0, prenomsAChanger: 0, vides: 0 };
  const aModifier = []; // { id, fields }
  const anomalies = []; // ids
  for (const r of records) {
    const f = r.fields || {};
    const nom = texte(f[t.champNom]);
    const prenom = texte(f[t.champPrenom]);
    if (!nom.trim() && !prenom.trim()) { stats.vides++; continue; }
    if (!ATTENDU.test(nom) || !ATTENDU.test(prenom)) { anomalies.push(r.id); continue; }
    const c = changements(f, t);
    if (!c) { stats.conformes++; continue; }
    if (c[t.champNom] !== undefined) stats.nomsAChanger++;
    if (c[t.champPrenom] !== undefined) stats.prenomsAChanger++;
    aModifier.push({ id: r.id, fields: c });
  }
  return { stats, aModifier, anomalies };
}

async function appliquer(base, t, aModifier) {
  const ecrits = [];
  for (let i = 0; i < aModifier.length; i += TAILLE_LOT) {
    const lot = aModifier.slice(i, i + TAILLE_LOT);
    try {
      await base(t.table).update(lot.map(({ id, fields }) => ({ id, fields })));
      ecrits.push(...lot);
    } catch (e) {
      // Arrêt au premier lot en échec : le script peut être relancé sans risque.
      console.log(`  ❌ lot ${i / TAILLE_LOT + 1} en échec (${resumeErreur(e)}) : ${lot.map((l) => l.id).join(", ")}`);
      console.log("  Arrêt de la table. Relancez le script : les fiches déjà écrites ne seront pas retouchées.");
      return { ecrits, echec: true };
    }
    console.log(`  lot ${i / TAILLE_LOT + 1}/${Math.ceil(aModifier.length / TAILLE_LOT)} écrit (${lot.length})`);
    await pause(PAUSE_MS);
  }
  return { ecrits, echec: false };
}

// Relecture des fiches écrites : la valeur stockée est-elle celle attendue ?
async function relire(base, t, ecrits) {
  const attendu = new Map(ecrits.map((e) => [e.id, e.fields]));
  const ids = [...attendu.keys()];
  const echecs = [];
  let verifiees = 0;
  for (let i = 0; i < ids.length; i += 50) {
    const lot = ids.slice(i, i + 50);
    const filterByFormula = `OR(${lot.map((id) => `RECORD_ID() = "${id}"`).join(", ")})`;
    const relus = await base(t.table).select({ filterByFormula, fields: [t.champNom, t.champPrenom] }).all();
    const parId = new Map(relus.map((r) => [r.id, r.fields || {}]));
    for (const id of lot) {
      const f = parId.get(id);
      const ok = f && Object.entries(attendu.get(id)).every(([champ, valeur]) => texte(f[champ]) === valeur);
      if (ok) verifiees++; else echecs.push(id);
    }
    await pause(PAUSE_MS);
  }
  return { verifiees, echecs };
}

async function main() {
  const cle = process.env.AIRTABLE_SECRET_KEY;
  const baseId = process.env.AIRTABLE_BASE_ID_SECURE;
  if (!cle || !baseId) {
    console.log("AIRTABLE_SECRET_KEY ou AIRTABLE_BASE_ID_SECURE manquant (voir l'en-tête du script).");
    process.exit(1);
  }
  const base = new Airtable({ apiKey: cle, requestTimeout: 30000 }).base(baseId);

  console.log(APPLIQUER ? "MODE --apply : écriture puis relecture\n" : "MODE DRY-RUN : aucune écriture\n");
  let erreur = false;

  for (const t of TABLES) {
    const { stats, aModifier, anomalies } = await analyser(base, t);
    console.log(`── ${t.table}`);
    console.log(`  fiches lues : ${stats.lues}`);
    console.log(`  déjà conformes : ${stats.conformes}`);
    console.log(`  nom et prénom vides : ${stats.vides}`);
    console.log(`  à modifier : ${aModifier.length} (noms : ${stats.nomsAChanger}, prénoms : ${stats.prenomsAChanger})`);
    console.log(`  anomalies, laissées telles quelles : ${anomalies.length}`);
    if (anomalies.length) console.log(`    ${anomalies.join(", ")}`);
    if (aModifier.length) console.log(`  fiches à modifier : ${aModifier.map((a) => a.id).join(", ")}`);

    if (APPLIQUER && aModifier.length) {
      const { ecrits, echec } = await appliquer(base, t, aModifier);
      const { verifiees, echecs } = await relire(base, t, ecrits);
      console.log(`  écrites : ${ecrits.length}, vérifiées : ${verifiees}, échecs de relecture : ${echecs.length}`);
      if (echecs.length) console.log(`    ${echecs.join(", ")}`);
      if (echec || echecs.length) erreur = true;
    }
    console.log("");
  }

  if (!APPLIQUER) console.log("Rien n'a été écrit. Pour appliquer : node scripts/majusculesNomsBoxeurs.js --apply");
  process.exit(erreur ? 1 : 0);
}

main().catch((e) => {
  console.log(`Erreur : ${resumeErreur(e)}`);
  process.exit(1);
});
