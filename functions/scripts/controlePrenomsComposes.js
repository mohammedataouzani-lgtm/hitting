/*
 * CONTRÔLE EN LECTURE SEULE : boxeurs dont le prénom et le nom ont pu être
 * déplacés par la modification d'un boxeur (FicheBoxeur.jsx, découpage au
 * premier espace) : « Jean Pierre » + « Dupont » → « Jean » + « Pierre Dupont ».
 * Aucune écriture (select uniquement). N'affiche ni nom, ni prénom, ni e-mail,
 * ni téléphone, ni licence : seulement des identifiants rec… et des nombres.
 *
 * Cloud Shell, avec votre propre accès :
 *   cd ~/hitting/functions && npm ci
 *   export AIRTABLE_SECRET_KEY="$(gcloud secrets versions access latest --secret=AIRTABLE_SECRET_KEY)"
 *   export AIRTABLE_BASE_ID_SECURE="$(gcloud secrets versions access latest --secret=AIRTABLE_BASE_ID_SECURE)"
 *   node scripts/controlePrenomsComposes.js
 */
const Airtable = require("airtable");

const mots = (s) => String(s ?? "").trim().split(/\s+/).filter(Boolean);
const cle = (s) => mots(s).map((m) => m.toLowerCase()).join(" ");
const licence = (v) => String(v ?? "").replace(/\s+/g, "").toLowerCase();

// Ce que produit le bug à partir de la saisie d'origine
function apresBug(prenom, nom) {
  const tout = mots(`${prenom} ${nom}`);
  return { prenom: tout[0] || "", nom: tout.slice(1).join(" ") };
}

// DEPLACE : correspond exactement au bug · IDENTIQUE : intact ·
// DIFFERENT : modifié autrement (à regarder) · A_VERIFIER : aucune saisie
// d'origine et nom de plusieurs mots · NON_TOUCHE : aucune saisie d'origine,
// nom d'un seul mot (le bug laisse toujours un nom de 2 mots ou plus).
function classer(boxeur, attente) {
  const p = boxeur.fields["Prénom"], n = boxeur.fields["Nom du boxeur"];
  if (!attente) return mots(n).length > 1 ? "A_VERIFIER" : "NON_TOUCHE";
  const pa = attente.fields["Prénom"], na = attente.fields["Nom"];
  if (cle(p) === cle(pa) && cle(n) === cle(na)) return "IDENTIQUE";
  const b = apresBug(pa, na);
  if (mots(pa).length > 1 && cle(p) === cle(b.prenom) && cle(n) === cle(b.nom)) return "DEPLACE";
  return "DIFFERENT";
}

async function main() {
  if (!process.env.AIRTABLE_SECRET_KEY || !process.env.AIRTABLE_BASE_ID_SECURE) {
    console.error("Secrets Airtable absents : voir les lignes « export » en tête du script.");
    process.exit(2);
  }
  const base = new Airtable({ apiKey: process.env.AIRTABLE_SECRET_KEY, requestTimeout: 30000 })
    .base(process.env.AIRTABLE_BASE_ID_SECURE);

  console.log("=== CONTRÔLE EN LECTURE SEULE (aucune écriture) ===");
  const boxeurs = await base("Boxeurs")
    .select({ fields: ["Prénom", "Nom du boxeur", "Boxeurs en attente", "Numéro licence"] }).all();
  const attentes = await base("Boxeurs en attente")
    .select({ fields: ["Prénom", "Nom", "Boxeurs", "Numéro de licence"] }).all();

  // Saisie d'origine : 1) lien entre les deux tables, 2) à défaut, n° de licence
  const parId = new Map(attentes.map((a) => [a.id, a]));
  const parBoxeur = new Map();
  const lier = (idBoxeur, a) => {
    const l = parBoxeur.get(idBoxeur) || [];
    if (!l.includes(a)) l.push(a);
    parBoxeur.set(idBoxeur, l);
  };
  for (const a of attentes) for (const id of a.fields["Boxeurs"] || []) lier(id, a);
  for (const b of boxeurs) for (const id of b.fields["Boxeurs en attente"] || []) if (parId.has(id)) lier(b.id, parId.get(id));
  const parLicence = new Map();
  for (const a of attentes) {
    const k = licence(a.fields["Numéro de licence"]);
    if (k) parLicence.set(k, [...(parLicence.get(k) || []), a]);
  }
  let viaLien = 0, viaLicence = 0;

  const resultats = {};
  for (const b of boxeurs) {
    let liees = parBoxeur.get(b.id) || [];
    if (liees.length) viaLien++;
    else {
      liees = parLicence.get(licence(b.fields["Numéro licence"])) || [];
      if (liees.length) viaLicence++;
    }
    // Plusieurs saisies liées (renvoi après refus) : la plus favorable l'emporte
    const classes = liees.length ? liees.map((a) => classer(b, a)) : [classer(b, null)];
    const c = ["IDENTIQUE", "DEPLACE", "DIFFERENT", "A_VERIFIER", "NON_TOUCHE"].find((x) => classes.includes(x));
    (resultats[c] = resultats[c] || []).push(
      `${b.id} (prénom ${mots(b.fields["Prénom"]).length} mot(s), nom ${mots(b.fields["Nom du boxeur"]).length} mot(s), ${liees.length} saisie(s) d'origine)`
    );
  }

  console.log(`Boxeurs lus : ${boxeurs.length} · saisies d'origine lues : ${attentes.length}`);
  console.log(`Saisie d'origine trouvée : ${viaLien} par lien, ${viaLicence} par n° de licence, ${boxeurs.length - viaLien - viaLicence} sans`);
  for (const c of ["DEPLACE", "DIFFERENT", "A_VERIFIER", "IDENTIQUE", "NON_TOUCHE"]) {
    console.log(`${c} : ${(resultats[c] || []).length}`);
  }
  for (const c of ["DEPLACE", "DIFFERENT", "A_VERIFIER"]) {
    if (!(resultats[c] || []).length) continue;
    console.log(`\n--- ${c} ---`);
    resultats[c].forEach((l) => console.log(`  ${l}`));
  }
  console.log("\nAucune donnée n'a été modifiée.");
}

// Le message d'erreur n'est pas affiché : il pourrait contenir une donnée personnelle
main().catch((err) => {
  console.error(`❌ Arrêt (${err.statusCode || err.code || "erreur"}) : vérifiez vos droits et les secrets.`);
  process.exit(1);
});
