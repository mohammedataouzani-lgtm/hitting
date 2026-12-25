// Catégories d'âge et de poids FFBoxe, saison 2026/2027, et compatibilité de
// deux boxeurs. Calcul pur : ni Airtable, ni Firestore, ni date du jour.
//
// Une valeur absente ou illisible (date, poids, sexe) donne null, jamais une
// catégorie par défaut ; deux boxeurs dont une donnée manque ne sont donc
// jamais déclarés compatibles.

// À mettre à jour à chaque saison : année de naissance des Minimes 1.
// Les catégories suivantes remontent d'une année à chaque fois.
const ANNEE_MINIMES_1 = 2014;
const CATEGORIES_AGE = ["Minimes 1", "Minimes 2", "Cadets 1", "Cadets 2", "Juniors 1", "Juniors 2", "Seniors"];

// Valeurs du champ « Sexe » d'Airtable
const HOMME = "Homme";
const FEMME = "Femme";

// Bornes basses des tranches, en kg ; la dernière tranche est ouverte.
const MINIMES = [36, 39, 42, 45, 48, 51, 54, 57, 60, 63, 66, 70, 75, 80, 90];
const CADETS = [44, 46, 48, 50, 52, 54, 57, 60, 63, 66, 70, 75, 80, 90];
const JUNIORS_SENIORS_FEMMES = [45, 48, 51, 54, 57, 60, 63, 65, 67, 70, 75, 80];
const JUNIORS_SENIORS_HOMMES = [46, 50, 52, 55, 57, 60, 63, 65, 67, 70, 75, 80, 85, 90];

const BORNES = {
  Minimes: { [HOMME]: MINIMES, [FEMME]: MINIMES },
  Cadets: { [HOMME]: CADETS, [FEMME]: CADETS },
  Juniors: { [HOMME]: JUNIORS_SENIORS_HOMMES, [FEMME]: JUNIORS_SENIORS_FEMMES },
  Seniors: { [HOMME]: JUNIORS_SENIORS_HOMMES, [FEMME]: JUNIORS_SENIORS_FEMMES },
};

// Année lue dans le texte, sans passer par Date (pas de décalage de fuseau) :
// « AAAA-MM-JJ » (Airtable) ou « JJ/MM/AAAA » (formulaire de l'app).
function anneeNaissance(dateNaissance) {
  const t = String(dateNaissance || "").trim();
  const m = t.match(/^(\d{4})-\d{2}-\d{2}/) || t.match(/^\d{2}\/\d{2}\/(\d{4})$/);
  return m ? Number(m[1]) : null;
}

// « Minimes 1 » … « Juniors 2 », « Seniors », ou null (trop jeune, date illisible)
function categorieAge(dateNaissance) {
  const annee = anneeNaissance(dateNaissance);
  if (annee === null || annee > ANNEE_MINIMES_1) return null;
  return CATEGORIES_AGE[Math.min(ANNEE_MINIMES_1 - annee, CATEGORIES_AGE.length - 1)];
}

// « Minimes », « Cadets », « Juniors », « Seniors », ou null
function groupeAge(dateNaissance) {
  const categorie = categorieAge(dateNaissance);
  return categorie && categorie.split(" ")[0];
}

// Tranche de poids : min inclus, max exclu (null pour la dernière, ouverte).
// Sous la première tranche, renvoie la première : le poids minimum n'est pas géré.
// Retourne null si le poids (0 = non renseigné), le sexe ou le groupe est inconnu.
function tranchePoids(poids, sexe, groupe) {
  const kg = Number(poids);
  const bornes = BORNES[groupe] && BORNES[groupe][sexe];
  if (!bornes || !Number.isFinite(kg) || kg <= 0) return null;
  let i = bornes.length - 1;
  while (i > 0 && kg < bornes[i]) i--;
  const min = bornes[i];
  const max = i + 1 < bornes.length ? bornes[i + 1] : null;
  return { min, max, libelle: max === null ? `${min} kg et plus` : `${min}-${max} kg` };
}

// Texte affiché dans l'app : « Seniors - 80-85 kg », ou null si une donnée manque
function libelleCategoriePoids({ dateNaissance, sexe, poids }) {
  const groupe = groupeAge(dateNaissance);
  const tranche = tranchePoids(poids, sexe, groupe);
  return tranche && `${groupe} - ${tranche.libelle}`;
}

// Boxeurs : { dateNaissance, sexe, poids, clubId } (clubId : id Airtable du club).
//
// Règle PROVISOIRE (première version) : même sexe, même groupe d'âge, même
// tranche de poids, clubs différents. L'écart d'âge de 2 ans, l'écart de
// poids, l'expérience et les frères/sœurs sont volontairement absents.
function sontCompatibles(boxeurA, boxeurB) {
  if (!boxeurA || !boxeurB) return false;
  if (!boxeurA.clubId || !boxeurB.clubId || boxeurA.clubId === boxeurB.clubId) return false;
  if (boxeurA.sexe !== boxeurB.sexe) return false;
  const groupeA = groupeAge(boxeurA.dateNaissance);
  const groupeB = groupeAge(boxeurB.dateNaissance);
  if (!groupeA || groupeA !== groupeB) return false;
  const trancheA = tranchePoids(boxeurA.poids, boxeurA.sexe, groupeA);
  const trancheB = tranchePoids(boxeurB.poids, boxeurB.sexe, groupeB);
  if (!trancheA || !trancheB) return false;
  return trancheA.min === trancheB.min && trancheA.max === trancheB.max;
}

module.exports = { categorieAge, groupeAge, tranchePoids, libelleCategoriePoids, sontCompatibles };
