// Poids d'un boxeur envoyé par l'app : entre 30 et 200 kg, une décimale au
// maximum, virgule ou point. Mêmes règles que app/utils/poids.js (les deux
// dossiers sont livrés séparément) ; test/poids.test.js vérifie qu'elles
// restent identiques.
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

module.exports = { MESSAGE_POIDS, lirePoids };
