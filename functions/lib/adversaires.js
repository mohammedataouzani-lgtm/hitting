// Adversaires possibles d'un boxeur, calculés à la volée à partir de la table
// Boxeurs avec les règles de categoriesFFBoxe.js. Partagé par
// getMatchsPossibles et addDemandeMatch : tout adversaire affiché par la
// première est donc accepté par la seconde.
//
// La date de naissance sert au calcul seulement : adversairesDe ne la renvoie
// pas, et rien n'est journalisé ici.

const { groupeAge, tranchePoids, sontCompatibles } = require("./categoriesFFBoxe");

const STATUT_VALIDE = "Validé";
// « Email du coach  » se termine par une espace dans Airtable : indispensable.
const CHAMPS = [
  "statut validation", "Prénom", "Nom du boxeur", "Sexe", "Date de naissance", "Poids",
  "Liaison vers Club", "Nom du club (from Liaison vers Club)",
  "Coach", "Email du coach ", "Photo du boxeur", "Palmares",
];

// Premier élément d'un lien ou d'une recherche (tableau), ou valeur simple
const premier = (v) => (Array.isArray(v) ? v[0] : v);
const texte = (v) => String(premier(v) || "").trim();

function lireFiche(record) {
  const f = record.fields || {};
  const photo = premier(f["Photo du boxeur"]);
  return {
    id: record.id,
    nomComplet: `${texte(f["Prénom"])} ${texte(f["Nom du boxeur"])}`.trim(),
    sexe: f["Sexe"] || "",
    dateNaissance: f["Date de naissance"] || "",
    poids: f["Poids"] || 0,
    // Le lien vers Club, et non la recherche « Club » qui passe par le coach
    clubId: premier(f["Liaison vers Club"]) || null,
    clubNom: texte(f["Nom du club (from Liaison vers Club)"]),
    coachIds: Array.isArray(f["Coach"]) ? f["Coach"] : [],
    emailCoach: texte(f["Email du coach "]),
    photoUrl: (photo && photo.url) || null,
    palmares: texte(f["Palmares"]),
  };
}

// Tous les boxeurs au statut « Validé » (une requête Airtable par centaine).
async function lireBoxeursValides(base) {
  const records = await base("Boxeurs").select({
    filterByFormula: `{statut validation} = "${STATUT_VALIDE}"`,
    fields: CHAMPS,
  }).all();
  return records
    .filter((r) => (r.fields || {})["statut validation"] === STATUT_VALIDE)
    .map(lireFiche);
}

// Adversaires de `monBoxeur` parmi `boxeurs` (fiches de lireBoxeursValides),
// sans date de naissance. Exclus : incompatibles (sontCompatibles), sans nom,
// du même coach, et sans coach ou sans e-mail de coach (aucune demande
// ne pourrait leur être envoyée).
function adversairesDe(monBoxeur, boxeurs) {
  return boxeurs
    .filter((b) => b.id !== monBoxeur.id
      && b.nomComplet
      && b.coachIds.length > 0 && b.emailCoach
      && !b.coachIds.some((id) => monBoxeur.coachIds.includes(id))
      && sontCompatibles(monBoxeur, b))
    .map(({ dateNaissance, ...b }) => {
      const groupe = groupeAge(dateNaissance);
      return { ...b, categoriePoids: `${groupe} - ${tranchePoids(b.poids, b.sexe, groupe).libelle}` };
    });
}

module.exports = { lireBoxeursValides, adversairesDe };
