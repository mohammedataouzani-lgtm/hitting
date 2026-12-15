// Téléphone du coach : Firestore (coaches/{uid}.telephone, écrit par l'app)
// → fiche Coach Airtable (n° 23 de AUDIT.md).
// Utilisé par le déclencheur syncTelephoneCoach (index.js) et par le script
// scripts/rattrapageTelephones.js.

const LONGUEUR_MAX = 30;
const CARACTERES_AUTORISES = /^[0-9+().\s-]*$/;

// Numéro accepté : texte de 30 caractères au plus, chiffres, espaces et + . ( ) -.
// Absent ou vide : accepté (téléphone effacé), valeur "".
// Les règles Firestore ne vérifient pas le format : tout le reste est refusé.
function normaliserTelephone(valeur) {
  if (valeur === undefined || valeur === null) return { valide: true, valeur: "" };
  if (typeof valeur !== "string") return { valide: false };
  const t = valeur.trim();
  if (t.length > LONGUEUR_MAX || !CARACTERES_AUTORISES.test(t)) return { valide: false };
  return { valide: true, valeur: t };
}

const telephonesEgaux = (a, b) => String(a || "").trim() === String(b || "").trim();

// uid Firebase : lettres et chiffres seulement. Rien d'autre n'est inséré dans une formule.
const estUidFirebase = (uid) => typeof uid === "string" && /^[A-Za-z0-9]{1,128}$/.test(uid);

// Fiches Coach portant ce Firebase UID (champ écrit par le serveur seul).
// L'uid n'est inséré dans la formule que s'il ne contient que des lettres et
// des chiffres (estUidFirebase) : ni guillemet, ni accolade, ni barre oblique
// inverse ne peuvent l'atteindre. Le contrôle exact reste à faire par l'appelant.
// `champs` : champs lus (par défaut ceux de la synchro du téléphone) ; null
// pour toute la fiche (authentifierCoach).
const CHAMPS_TELEPHONE = ["Email", "Firebase UID", "Téléphone"];
async function lireFichesCoachParUid(base, uid, { champs = CHAMPS_TELEPHONE } = {}) {
  if (!estUidFirebase(uid)) return [];
  const options = { filterByFormula: `{Firebase UID} = "${uid}"`, maxRecords: 10 };
  if (champs) options.fields = champs;
  return base("Coach").select(options).all();
}

// Une seule fiche porte l'uid : c'est elle. Plusieurs : celle dont l'e-mail est
// celui du compte Auth, si elle est unique. Sinon aucune (raison donnée).
function choisirFicheCoach(fiches, uid, emailAuth) {
  const memeUid = (fiches || []).filter((f) => (f.fields || {})["Firebase UID"] === uid);
  if (memeUid.length === 1) return { fiche: memeUid[0] };
  if (memeUid.length === 0) return { fiche: null, raison: "AUCUNE_FICHE" };
  const email = String(emailAuth || "").trim().toLowerCase();
  const parEmail = memeUid.filter((f) => String((f.fields || {}).Email || "").trim().toLowerCase() === email);
  if (parEmail.length === 1) return { fiche: parEmail[0] };
  return { fiche: null, raison: "FICHES_AMBIGUES" };
}

// Valeur à écrire dans le champ « Téléphone » (null efface le champ).
const valeurAirtable = (telephone) => (telephone ? telephone : null);

module.exports = {
  normaliserTelephone,
  telephonesEgaux,
  estUidFirebase,
  lireFichesCoachParUid,
  choisirFicheCoach,
  valeurAirtable,
};
