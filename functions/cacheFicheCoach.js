// Cache court (60 s, en mémoire, par uid) de la fiche Coach retrouvée par
// authentifierCoach, pour ne pas relire Airtable à chaque appel.
//
// Chaque Cloud Function tourne dans ses propres instances : un cache en
// mémoire n'est pas partagé entre elles. L'invalidation passe donc par un
// numéro de version dans Firestore (versionsFicheCoach/{uid}, collection
// fermée aux clients) : toute fonction qui modifie la fiche Coach l'incrémente
// (invaliderFicheCoach), et une entrée n'est utilisée que si sa version est la
// version courante.
//
// Jamais de cache pour « fiche introuvable » : seules les fiches trouvées sont
// enregistrées.

const DUREE_CACHE_MS = 60 * 1000;
const TAILLE_MAX = 500;
const entrees = new Map();

// Retourne { emailCoach, coach } si une entrée valide existe pour ce uid, cet
// e-mail de jeton et cette version de fiche, sinon null.
function lire(uid, emailJeton, version) {
  const e = entrees.get(uid);
  if (!e) return null;
  if (e.expire <= Date.now() || e.emailJeton !== emailJeton || e.version !== version) {
    entrees.delete(uid);
    return null;
  }
  return { emailCoach: e.emailCoach, coach: e.coach };
}

function ecrire(uid, emailJeton, version, emailCoach, coach) {
  if (!coach) return; // jamais de cache pour une fiche introuvable
  if (entrees.size >= TAILLE_MAX) {
    const maintenant = Date.now();
    for (const [cle, e] of entrees) if (e.expire <= maintenant) entrees.delete(cle);
    if (entrees.size >= TAILLE_MAX) entrees.delete(entrees.keys().next().value);
  }
  entrees.set(uid, { emailJeton, version, emailCoach, coach, expire: Date.now() + DUREE_CACHE_MS });
}

function supprimer(uid) {
  entrees.delete(uid);
}

function vider() {
  entrees.clear();
}

module.exports = { lire, ecrire, supprimer, vider, DUREE_CACHE_MS };
