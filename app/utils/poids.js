// Poids d'un boxeur : saisie du coach et affichage.
//
// lirePoids et MESSAGE_POIDS suivent les mêmes règles que functions/lib/poids.js
// (les deux dossiers sont livrés séparément) ; test/poids.test.js vérifie
// qu'elles restent identiques.
//
// Module CommonJS, sans React : importé par l'app (Metro) et testé avec node.
const POIDS_MIN = 30;
const POIDS_MAX = 200;
const MESSAGE_POIDS = `Le poids doit être un nombre entre ${POIDS_MIN} et ${POIDS_MAX} kg, avec une décimale au maximum.`;

// Nombre en kg, ou null si la valeur est refusée
function lirePoids(valeur) {
  if (typeof valeur !== "string" && typeof valeur !== "number") return null;
  const texte = String(valeur).trim().replace(",", ".");
  if (!/^\d{2,3}(\.\d)?$/.test(texte)) return null;
  const kg = Number(texte);
  return kg >= POIDS_MIN && kg <= POIDS_MAX ? kg : null;
}

// Champ `kg` de la carte d'un boxeur : 80.5 → « 80,5 kg », absent ou 0 → « — »
function texteKg(poids) {
  return poids ? `${String(poids).replace(".", ",")} kg` : "—";
}

// Inverse, pour préremplir le formulaire : « 80,5 kg » → « 80,5 », « — » → vide
function saisieDepuisKg(kg) {
  const m = /^(.+) kg$/.exec(kg || "");
  return m ? m[1] : "";
}

module.exports = { MESSAGE_POIDS, lirePoids, texteKg, saisieDepuisKg };
