// Rattachement des demandes de match et des résultats aux fiches Coach
// (A7, n° 11). Partagé par index.js et scripts/migrationDemandesCoach.js.
//
// Une demande désigne ses deux coachs de deux façons :
//   - les liens « Coach demandeur » / « Coach destinataire » vers la table
//     Coach, et leurs recherches « UID coach demandeur » / « UID coach
//     destinataire » (Firebase UID de la fiche liée) ;
//   - les anciens champs texte « Email Coach 1 » / « Email coach 2 », toujours
//     remplis (automatisations Airtable, demandes pas encore migrées).
// Les résultats n'ont pas de lien propre : « UID coach A » / « UID coach B »
// reprennent les UID de la demande liée, « Email coach A » / « Email coach B »
// ses e-mails.
//
// Règle : un côté rempli (lien ou UID) décide seul ; l'e-mail ne sert que
// pour un côté vide. Ainsi, une adresse changée puis reprise par quelqu'un
// d'autre ne donne pas accès aux demandes déjà rattachées.

const DEMANDE = {
  demandeur: { lien: "Coach demandeur", uid: "UID coach demandeur", email: "Email Coach 1" },
  destinataire: { lien: "Coach destinataire", uid: "UID coach destinataire", email: "Email coach 2" },
};
const RESULTAT = {
  A: { uid: "UID coach A", email: "Email coach A" },
  B: { uid: "UID coach B", email: "Email coach B" },
};
// Champs à ajouter aux listes `fields` des lectures
const CHAMPS_DEMANDE = ["Coach demandeur", "UID coach demandeur", "Coach destinataire", "UID coach destinataire"];
const CHAMPS_RESULTAT = ["UID coach A", "UID coach B"];

const UID_REGEX = /^[A-Za-z0-9]{1,128}$/;
const estUid = (v) => typeof v === "string" && UID_REGEX.test(v);

// Premier élément d'un lien ou d'une recherche (tableau), ou valeur simple
const premier = (v) => (Array.isArray(v) ? v[0] : v);
const texte = (v) => {
  const x = premier(v);
  return x === undefined || x === null ? "" : String((x && x.name) || x).trim();
};
const emailDe = (v) => texte(v).toLowerCase();

const echapper = (valeur) => String(valeur).replace(/\\/g, "\\\\").replace(/"/g, '\\"');

// Le coach connecté, tel que le comparent les fonctions ci-dessous
const coachConnecte = (auth) => ({
  uid: estUid(auth.uid) ? auth.uid : "",
  ficheId: auth.coach ? auth.coach.id : "",
  email: String(auth.email || "").trim().toLowerCase(),
});

// Ce côté (demandeur, destinataire, A ou B) est-il celui du coach `moi` ?
function estAuCoach(f, cote, moi) {
  const lien = cote.lien ? texte(f[cote.lien]) : "";
  const uid = texte(f[cote.uid]);
  if (lien || uid) {
    return (!!uid && uid === moi.uid) || (!!lien && lien === moi.ficheId);
  }
  return !!moi.email && emailDe(f[cote.email]) === moi.email;
}

// Préfiltre Airtable : la fiche concerne-t-elle `moi` sur l'un des `cotes` ?
// UID ou e-mail (pour les côtés pas encore rattachés). Ce n'est qu'un
// préfiltre (FIND accepte aussi une sous-chaîne) : estAuCoach décide ensuite.
function formuleCoach(moi, cotes) {
  const tests = [];
  for (const cote of cotes) {
    if (moi.uid) tests.push(`FIND("${echapper(moi.uid)}", {${cote.uid}} & "")`);
    if (moi.email) tests.push(`FIND("${echapper(moi.email)}", LOWER({${cote.email}} & ""))`);
  }
  if (tests.length === 0) return "FALSE()";
  return tests.length === 1 ? tests[0] : `OR(${tests.join(", ")})`;
}

// Destinataire d'une notification pour ce côté : UID s'il est connu, e-mail sinon
const cibleDuCote = (f, cote) => {
  const uid = texte(f[cote.uid]);
  return { uid: estUid(uid) ? uid : "", email: emailDe(f[cote.email]) };
};

module.exports = {
  DEMANDE, RESULTAT, CHAMPS_DEMANDE, CHAMPS_RESULTAT,
  estUid, texte, emailDe, coachConnecte, estAuCoach, formuleCoach, cibleDuCote,
};
