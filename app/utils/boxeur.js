// Prénom et nom d'un boxeur : toujours gardés en deux champs séparés.
//
// Le serveur (getBoxeurs) renvoie « prenom » et « nom » séparément. L'app les
// garde tels quels dans `prenom` et `nomFamille`, et ne construit le nom
// complet (`nom`) que pour l'affichage. Il ne faut jamais redécouper ce nom
// complet : un prénom composé (« Jean Pierre ») serait coupé au premier espace.
//
// Module CommonJS, sans React : il est importé par l'app (Metro) et testé
// avec node (test/boxeur.test.js).

// Espaces de début et de fin retirés, espaces multiples ramenés à un seul.
function nettoyer(valeur) {
  return String(valeur == null ? "" : valeur).trim().replace(/\s+/g, " ");
}

// Majuscules à la française (é → É, ç → Ç, œ → Œ). Repli sur toUpperCase si
// le moteur JavaScript refuse la locale : le résultat est le même en français.
function majuscules(texte) {
  try {
    return texte.toLocaleUpperCase("fr");
  } catch (_) {
    return texte.toUpperCase();
  }
}

// Nom de famille : entièrement en majuscules, accents conservés.
function nomEnMajuscules(nomFamille) {
  return majuscules(nettoyer(nomFamille));
}

// Prénom : majuscule à la première lettre et après chaque espace ou trait
// d'union (« jean-pierre » → « Jean-Pierre »), le reste inchangé.
function prenomFormate(prenom) {
  return nettoyer(prenom).replace(/(^|[ -])([^ -])/g, (_, avant, lettre) => avant + majuscules(lettre));
}

// Nom complet affiché : « Prénom Nom », sans espace parasite si l'un manque.
function nomComplet(prenom, nomFamille) {
  return [nettoyer(prenom), nettoyer(nomFamille)].filter(Boolean).join(" ");
}

// Champs de nom de la carte d'un boxeur, à partir de ce que renvoie le serveur
// ({ prenom, nom }) ou de ce que le coach vient de saisir. Prénom mis en forme,
// nom en majuscules ; appliqué deux fois, le résultat ne change pas.
function nomsDuBoxeur(prenom, nomFamille) {
  const p = prenomFormate(prenom);
  const n = nomEnMajuscules(nomFamille);
  return { prenom: p, nomFamille: n, nom: nomComplet(p, n) };
}

// Prénom et nom à préremplir ou à envoyer au serveur, pour une carte de boxeur.
// Sans `prenom` ni `nomFamille` (objet construit ailleurs), on ne devine pas :
// tout le nom complet va dans le nom, tel quel (sans mise en forme : il
// contient peut-être le prénom), et le prénom reste vide.
function nomsPourEnvoi(boxeur) {
  const b = boxeur || {};
  if (b.prenom === undefined && b.nomFamille === undefined) {
    return { prenom: "", nom: nettoyer(b.nom) };
  }
  return { prenom: prenomFormate(b.prenom), nom: nomEnMajuscules(b.nomFamille) };
}

module.exports = { nettoyer, nomEnMajuscules, prenomFormate, nomComplet, nomsDuBoxeur, nomsPourEnvoi };
