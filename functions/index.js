const util = require('util');
global.util = util;

const { onRequest } = require("firebase-functions/v2/https");
const { onDocumentCreated, onDocumentUpdated } = require("firebase-functions/v2/firestore");
const { setGlobalOptions } = require("firebase-functions/v2");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { logger } = require("firebase-functions");

const admin = require("firebase-admin");
const cacheFicheCoach = require("./cacheFicheCoach");
const telephoneCoach = require("./telephoneCoach");
const coachsDemandes = require("./coachsDemandes");
const imagesRecues = require("./imagesRecues");
const axios = require("axios");
const crypto = require("crypto");
const Airtable = require("airtable");

admin.initializeApp();

setGlobalOptions({ region: "europe-west9" });
async function sendPushNotification(expoPushToken, title, body, data = {}) {
  if (!expoPushToken) {
    console.log('⚠️ Pas de push token, notification ignorée.');
    return;
  }
  try {
    await axios.post('https://exp.host/--/api/v2/push/send', {
      to: expoPushToken,
      sound: 'default',
      title,
      body,
      data,
    }, {
      headers: {
        Accept: 'application/json',
        'Accept-encoding': 'gzip, deflate',
        'Content-Type': 'application/json',
      },
    });
    console.log('✅ Push envoyé:', title);
  } catch (error) {
    console.error('❌ Erreur envoi push:', error.response ? error.response.data : error.message);
  }
}

async function getCoachPushTokenByEmail(email) {
  if (!email) return null;
  const snap = await admin.firestore()
    .collection('coaches')
    .where('email', '==', email.toLowerCase())
    .limit(1)
    .get();
  if (snap.empty) return null;
  return snap.docs[0].data().expoPushToken || null;
}

// Jeton push d'un coach désigné par son UID (A7) quand il est connu, sinon par
// son e-mail : l'UID ne change pas quand le coach change d'adresse.
async function getCoachPushToken({ uid, email }) {
  if (coachsDemandes.estUid(uid)) {
    const snap = await admin.firestore().doc(`coaches/${uid}`).get();
    if (snap.exists) return snap.get("expoPushToken") || null;
  }
  return getCoachPushTokenByEmail(email);
}

// ===== Règle métier : un club = un seul coach =====
// Ids Airtable des clubs déjà rattachés à un coach côté Firestore :
// coachs existants (coaches.clubId) + verrous posés par registerCoach (clubClaims).
async function getClubIdsPrisFirestore() {
  const db = admin.firestore();
  const [coachesSnap, claimsSnap] = await Promise.all([
    db.collection('coaches').select('clubId').get(),
    db.collection('clubClaims').get(),
  ]);
  const ids = new Set();
  coachesSnap.forEach((d) => { const clubId = d.get('clubId'); if (clubId) ids.add(clubId); });
  claimsSnap.forEach((d) => ids.add(d.id));
  return ids;
}

// ===== Identité du coach côté serveur =====
// L'identité vient du jeton Firebase vérifié : son e-mail (decoded.email),
// et à défaut son uid (champ « Firebase UID » de la fiche Coach, écrit par le
// serveur seul). Jamais du corps de la requête. coaches/{uid}.airtableRecordId
// ne sert pas à reconnaître le coach : il est seulement comparé, pour
// avertissement, à la fiche trouvée par l'uid (signalerAirtableRecordIdDivergent).

const RECORD_ID_REGEX = /^rec[A-Za-z0-9]{14}$/;
const estIdAirtable = (id) => typeof id === "string" && RECORD_ID_REGEX.test(id);

// Échappe une valeur avant de l'insérer entre guillemets dans une formule Airtable.
const echapperFormule = (valeur) => String(valeur).replace(/\\/g, "\\\\").replace(/"/g, '\\"');

// Premier élément d'un champ lookup (tableau) ou valeur simple, en minuscules.
const emailDeChamp = (val) => String((Array.isArray(val) ? val[0] : val) || "").trim().toLowerCase();

const creerBaseAirtable = () =>
  new Airtable({ apiKey: process.env.AIRTABLE_SECRET_KEY, requestTimeout: 10000 })
    .base(process.env.AIRTABLE_BASE_ID_SECURE);

// ----- Lectures Airtable restreintes (n° 20) -----
// Les tables ne sont plus lues en entier : chaque lecture porte un filtre.
// Préfiltre « contient l'e-mail » : `{champ} & ""` convertit en texte un champ
// texte comme un lookup (valeurs jointes par des virgules). FIND accepterait
// aussi « ba@club.fr » pour « a@club.fr » : le contrôle exact fait en
// JavaScript derrière chaque lecture reste donc indispensable.
const formuleContientEmail = (email, ...champs) => {
  const e = echapperFormule(String(email || "").trim().toLowerCase());
  const tests = champs.map((champ) => `FIND("${e}", LOWER({${champ}} & ""))`);
  return tests.length === 1 ? tests[0] : `OR(${tests.join(", ")})`;
};

// Lecture de fiches par identifiant, par lots (formule de longueur bornée).
// Les identifiants qui n'ont pas la forme « rec… » sont ignorés : rien
// d'autre n'est jamais inséré dans la formule.
const TAILLE_LOT_IDS = 50;
async function lireParIds(base, table, ids, fields) {
  const liste = [...new Set([...ids].filter((id) => typeof id === "string" && /^rec[A-Za-z0-9]{14}$/.test(id)))];
  const fiches = [];
  for (let i = 0; i < liste.length; i += TAILLE_LOT_IDS) {
    const lot = liste.slice(i, i + TAILLE_LOT_IDS);
    const filterByFormula = `OR(${lot.map((id) => `RECORD_ID() = "${id}"`).join(", ")})`;
    fiches.push(...await base(table).select({ filterByFormula, fields }).all());
  }
  return fiches;
}

// ----- Photos de licence et de boxeurs (n° 4) -----
// Le fichier reste privé dans Storage. Airtable reçoit un lien signé et copie
// le fichier sur ses propres serveurs : c'est cette copie que l'app affiche.
// V4 : 7 jours au plus. On garde une marge d'une heure sous ce maximum.
const VALIDITE_LIEN_PHOTO_MS = 7 * 24 * 60 * 60 * 1000 - 60 * 60 * 1000;

// Enregistre une photo dans `dossier` et renvoie le lien signé.
// `image` vient de imagesRecues.lireImageBase64 (format et taille déjà
// contrôlés, A8) : { buffer, type, ext }.
// En cas d'échec : erreur explicite dans les journaux (nom de la fonction,
// dossier, code d'erreur ; sans uid ni nom de fichier), puis l'erreur remonte.
async function enregistrerPhotoPrivee(image, dossier, uid, fonction) {
  try {
    const file = admin.storage().bucket().file(`${dossier}/${uid}_${Date.now()}.${image.ext}`);
    await file.save(image.buffer, { metadata: { contentType: image.type } });
    const [url] = await file.getSignedUrl({
      version: "v4",
      action: "read",
      expires: Date.now() + VALIDITE_LIEN_PHOTO_MS,
    });
    return url;
  } catch (err) {
    logger.error(`❌ ${fonction} : photo non enregistrée (dossier ${dossier})`, {
      event: "PHOTO_ECHEC", fonction, dossier,
      code: err.code || null,
      erreur: String(err.message || "").split(uid).join("<uid>"),
    });
    throw err;
  }
}

// ----- Journaux sans donnée personnelle -----
// Jamais d'e-mail ni de téléphone en clair : l'uid est réduit à ses 6 premiers
// caractères, une adresse à son seul domaine.
const uidCourt = (uid) => String(uid || "").slice(0, 6);
const domaineEmail = (email) => {
  const e = String(email || "").trim().toLowerCase();
  const i = e.lastIndexOf("@");
  return i >= 0 ? e.slice(i + 1) : "";
};

// Repli quand l'e-mail du jeton ne désigne aucune fiche Coach (adresse changée
// dans Firebase Auth mais pas dans Airtable) : fiche qui porte le Firebase UID
// du jeton (champ écrit par le serveur seul, rempli sur toutes les fiches).
// coaches/{uid}.airtableRecordId ne sert plus à la trouver : il pouvait désigner
// une fiche supprimée, à laquelle Airtable répond 403 (et non 404), d'où une
// erreur 500 au lieu de « aucune fiche » (15/12/2026).
// Retourne la fiche Airtable (tous ses champs), ou null : aucune fiche, ou
// plusieurs fiches pour cet uid (on refuse plutôt que de deviner, comme pour
// l'e-mail). Une erreur Airtable remonte.
async function retrouverCoachParUid(base, uid, emailJeton) {
  const lues = await telephoneCoach.lireFichesCoachParUid(base, uid, { champs: null });
  // Contrôle exact : la formule Airtable ne sert que de préfiltre
  const fiches = lues.filter((r) => (r.fields || {})["Firebase UID"] === uid);
  if (fiches.length === 0) return null;
  if (fiches.length > 1) {
    logger.error(`❌ ${fiches.length} fiches Coach pour le Firebase UID ${uidCourt(uid)}…`, {
      event: "COACH_FICHES_MULTIPLES", critere: "uid", uid: uidCourt(uid), ids: fiches.map((r) => r.id),
    });
    return null;
  }
  const fiche = fiches[0];
  await signalerAirtableRecordIdDivergent(uid, fiche.id);

  // Incohérence à corriger : l'e-mail Airtable doit redevenir celui du jeton
  // (changerEmailCoach le fait, ou une correction à la main dans Airtable).
  logger.error(`⚠️ Coach ${uidCourt(uid)}… reconnu par son uid : e-mail du jeton différent de celui de la fiche`, {
    event: "COACH_EMAIL_DIVERGENT", uid: uidCourt(uid), airtableRecordId: fiche.id,
    domaineJeton: domaineEmail(emailJeton), domaineAirtable: domaineEmail((fiche.fields || {}).Email),
  });
  return fiche;
}

// coaches/{uid}.airtableRecordId devrait désigner la fiche trouvée par l'uid.
// Sinon : simple avertissement, Firestore n'est pas modifié. Une erreur de
// lecture est journalisée sans faire échouer l'authentification.
async function signalerAirtableRecordIdDivergent(uid, ficheId) {
  try {
    const snap = await admin.firestore().doc(`coaches/${uid}`).get();
    const enregistre = snap.exists ? snap.get("airtableRecordId") : null;
    if (enregistre === ficheId) return;
    logger.warn(`⚠️ coaches/${uidCourt(uid)}… : airtableRecordId différent de la fiche Coach trouvée par l'uid`, {
      event: "COACH_AIRTABLE_ID_DIVERGENT", uid: uidCourt(uid), ficheId,
      etat: !snap.exists ? "DOCUMENT_ABSENT" : (enregistre ? "AUTRE_FICHE" : "ID_ABSENT"),
    });
  } catch (err) {
    logger.warn("⚠️ coaches/{uid} illisible : airtableRecordId non comparé", {
      event: "COACH_AIRTABLE_ID_NON_COMPARE", uid: uidCourt(uid), erreur: err.message,
    });
  }
}

// L'e-mail du jeton a-t-il été vérifié ? Le jeton fige email_verified au moment
// où il est émis : juste après verifyEmailCode, l'app (1.0.5) envoie encore un
// jeton avec false, sans le rafraîchir. On relit alors le compte Firebase Auth,
// et on n'accepte que si l'adresse vérifiée est bien celle du jeton.
// Une erreur Auth autre que « compte introuvable » remonte (→ 500 chez l'appelant).
async function emailEstVerifie(decoded) {
  if (decoded.email_verified === true) return true;
  const emailJeton = String(decoded.email || "").trim().toLowerCase();
  if (!emailJeton) return false;
  let utilisateur;
  try {
    utilisateur = await admin.auth().getUser(decoded.uid);
  } catch (err) {
    if (err.code === "auth/user-not-found") return false;
    throw err;
  }
  return utilisateur.emailVerified === true
    && String(utilisateur.email || "").trim().toLowerCase() === emailJeton;
}

const refuserEmailNonVerifie = (res) => res.status(403).json({
  success: false,
  code: "EMAIL_NON_VERIFIE",
  error: "Votre adresse e-mail n'a pas été vérifiée.",
});

// Version courante de la fiche Coach d'un uid (versionsFicheCoach/{uid}), pour
// le cache de authentifierCoach. null si la lecture échoue : le cache est alors
// ignoré (ni lu ni écrit), la fiche est relue dans Airtable.
async function lireVersionFicheCoach(uid) {
  try {
    const snap = await admin.firestore().doc(`versionsFicheCoach/${uid}`).get();
    const version = snap.exists ? snap.get("version") : null;
    return typeof version === "string" ? version : "initiale";
  } catch (err) {
    console.error("⚠️ lireVersionFicheCoach: lecture impossible, cache ignoré:", err.message);
    return null;
  }
}

// À appeler par toute fonction qui modifie (ou supprime) la fiche Coach d'un uid :
// invalide le cache dans toutes les instances. Un échec est journalisé sans faire
// échouer l'appelant (au pire, l'ancienne fiche reste utilisée 60 s au plus).
async function invaliderFicheCoach(uid) {
  cacheFicheCoach.supprimer(uid);
  try {
    await admin.firestore().doc(`versionsFicheCoach/${uid}`).set({ version: crypto.randomUUID() });
  } catch (err) {
    logger.error("❌ invaliderFicheCoach: version non mise à jour", { event: "CACHE_COACH_INVALIDATION_ECHEC", uid, erreur: err.message });
  }
}

// Vérifie le jeton et retrouve la fiche Coach Airtable correspondant à son e-mail,
// ou à défaut à son uid (voir retrouverCoachParUid).
// En cas d'échec, envoie la réponse (401 / 403 / 500) et retourne null :
// l'appelant doit alors simplement faire `return`.
// Succès : { uid, email, authTime, coach } où coach = { id, fields } ou null quand
// ficheObligatoire = false et qu'aucune fiche n'existe.
// `email` est celui de la fiche Coach quand elle est trouvée par le repli : les
// appelants le comparent aux e-mails stockés dans Airtable (demandes, résultats).
// Un e-mail non vérifié est refusé (403 EMAIL_NON_VERIFIE). Avec
// emailNonVerifieAccepte (suppression de compte seulement), il passe, mais
// sans lecture Airtable : coach = null et emailVerifie = false.
async function authentifierCoach(req, res, base, { ficheObligatoire = true, emailNonVerifieAccepte = false } = {}) {
  const authorizationHeader = req.headers.authorization || "";
  if (!authorizationHeader.startsWith("Bearer ")) {
    res.status(401).json({ success: false, error: "Non autorisé" });
    return null;
  }

  let decoded;
  try {
    decoded = await admin.auth().verifyIdToken(authorizationHeader.slice("Bearer ".length).trim());
  } catch (err) {
    res.status(401).json({ success: false, error: "Jeton invalide ou expiré" });
    return null;
  }

  const uid = decoded.uid;
  const email = String(decoded.email || "").trim().toLowerCase();
  if (!email) {
    res.status(403).json({ success: false, error: "Aucun e-mail associé à ce compte" });
    return null;
  }

  let emailVerifie;
  try {
    emailVerifie = await emailEstVerifie(decoded);
  } catch (err) {
    console.error("❌ authentifierCoach: lecture du compte Auth impossible:", err.message);
    res.status(500).json({ success: false, error: "Erreur interne du serveur" });
    return null;
  }
  if (!emailVerifie) {
    if (!emailNonVerifieAccepte) {
      refuserEmailNonVerifie(res);
      return null;
    }
    // Adresse non prouvée : on ne cherche aucune fiche Coach avec elle.
    return { uid, email, authTime: decoded.auth_time || 0, coach: null, emailVerifie: false };
  }

  // Cache court de la fiche (voir cacheFicheCoach.js)
  const versionFiche = await lireVersionFicheCoach(uid);
  const enCache = versionFiche === null ? null : cacheFicheCoach.lire(uid, email, versionFiche);
  if (enCache) {
    return { uid, email: enCache.emailCoach, authTime: decoded.auth_time || 0, coach: enCache.coach, emailVerifie: true };
  }

  let records;
  try {
    records = await base("Coach").select({
      filterByFormula: `LOWER(TRIM({Email})) = "${echapperFormule(email)}"`,
      maxRecords: 10,
    }).all();
  } catch (err) {
    console.error("❌ authentifierCoach: lecture Airtable impossible:", err.message);
    res.status(500).json({ success: false, error: "Erreur interne du serveur" });
    return null;
  }

  // Plusieurs fiches pour le même e-mail : on ne retient que celle qui porte
  // le Firebase UID du jeton. Sans elle, on refuse plutôt que de deviner.
  let coach = null;
  if (records.length === 1) {
    coach = records[0];
  } else if (records.length > 1) {
    coach = records.find((r) => (r.fields || {})["Firebase UID"] === uid) || null;
    if (!coach) {
      logger.error(`❌ ${records.length} fiches Coach pour une adresse @${domaineEmail(email)}, aucune avec le Firebase UID ${uidCourt(uid)}…`, {
        event: "COACH_FICHES_MULTIPLES", critere: "email", uid: uidCourt(uid), domaine: domaineEmail(email), ids: records.map((r) => r.id),
      });
    }
  }

  let emailCoach = email;
  if (!coach) {
    try {
      coach = await retrouverCoachParUid(base, uid, email);
    } catch (err) {
      console.error("❌ authentifierCoach: repli par uid impossible:", err.message);
      res.status(500).json({ success: false, error: "Erreur interne du serveur" });
      return null;
    }
    const emailFiche = coach ? String((coach.fields || {}).Email || "").trim().toLowerCase() : "";
    if (emailFiche) emailCoach = emailFiche;
  }

  if (coach && versionFiche !== null) {
    cacheFicheCoach.ecrire(uid, email, versionFiche, emailCoach, { id: coach.id, fields: coach.fields || {} });
  }

  if (!coach && ficheObligatoire) {
    // Compte connecté sans fiche Coach : inscription interrompue, à relancer.
    // Nom de la fonction : FUNCTION_TARGET, posé par Cloud Functions sur
    // chaque fonction déployée (une fonction par service en 2e génération).
    logger.warn(`⚠️ Compte ${uidCourt(uid)}… sans fiche Coach`, {
      event: "FICHE_COACH_ABSENTE", uid: uidCourt(uid), fonction: process.env.FUNCTION_TARGET || "inconnue",
    });
    // Statut 403 inchangé (apps 1.0.5 / 1.0.6) ; le code permet à une version
    // future de renvoyer le coach vers la fin de son inscription.
    res.status(403).json({
      success: false,
      code: "FICHE_COACH_ABSENTE",
      error: "Votre inscription n'est pas terminée. Contactez-nous pour la finaliser.",
    });
    return null;
  }

  return {
    uid,
    email: emailCoach,
    authTime: decoded.auth_time || 0,
    coach: coach ? { id: coach.id, fields: coach.fields || {} } : null,
    emailVerifie: true,
  };
}

// ===== CLOUD FUNCTION v2: getClubs =====
exports.getClubs = onRequest({
  secrets: ["AIRTABLE_SECRET_KEY", "AIRTABLE_BASE_ID_SECURE"]
}, async (req, res) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.set('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.status(204).send(''); return; }
  try {
    const base = new Airtable({ apiKey: process.env.AIRTABLE_SECRET_KEY, requestTimeout: 10000 })
      .base(process.env.AIRTABLE_BASE_ID_SECURE);

    // .all() pagine : la table Club dépasse largement les 100 fiches d'une page
    const [records, clubsPris] = await Promise.all([
      base('Club').select({ fields: ['Nom du club', 'Ville', 'Code postal', 'Région', 'Coach'] }).all(),
      getClubIdsPrisFirestore(),
    ]);

    const clubs = records.map(record => {
      const f = record.fields || {};
      let regionRaw = f['Région'] || '';
      let regionClean = Array.isArray(regionRaw) ? (regionRaw[0] || '') : regionRaw;
      // Pris si un coach y est rattaché côté Firestore (source de vérité à l'inscription)
      // ou côté Airtable (lien Club.Coach, rempli après coup par syncCoachToAirtableV2)
      const coachsAirtable = Array.isArray(f['Coach']) ? f['Coach'] : [];
      const isTaken = clubsPris.has(record.id) || coachsAirtable.length > 0;
      return { id: record.id, name: f['Nom du club'] ? String(f['Nom du club']) : 'Sans nom', ville: f['Ville'] ? String(f['Ville']) : '', codePostal: f['Code postal'] ? String(f['Code postal']) : '', region: String(regionClean), isTaken };
    });
    console.log(`✅ ${clubs.length} clubs prêts (${clubs.filter(c => c.isTaken).length} déjà pris).`);
    return res.status(200).json({ clubs });
  } catch (error) {
    console.error('❌ Erreur getClubs :', error.response ? error.response.data : error.message);
    return res.status(500).json({ error: "Erreur lors de la récupération des clubs" });
  }
});

// ===== CLOUD FUNCTION v2: registerCoach =====
// Crée le profil coach (coaches/{uid}) à l'inscription, en garantissant qu'un club
// n'est rattaché qu'à un seul coach. La transaction Firestore sérialise deux
// inscriptions simultanées sur le même club : la seconde échoue en 409.
// Remplace l'écriture directe (setDoc) faite auparavant par l'app.
// ⚠️ Tant que les règles Firestore autorisent l'app à créer coaches/{uid}, les
// anciennes versions de l'app contournent ce contrôle.
exports.registerCoach = onRequest({
  secrets: ["AIRTABLE_SECRET_KEY", "AIRTABLE_BASE_ID_SECURE"]
}, async (req, res) => {
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") return res.status(204).send("");
  if (req.method !== "POST") return res.status(405).json({ success: false, error: "Méthode non autorisée" });

  const authorizationHeader = req.headers.authorization;
  if (!authorizationHeader || !authorizationHeader.startsWith("Bearer ")) {
    return res.status(401).json({ success: false, error: "Non autorisé" });
  }

  try {
    const decoded = await admin.auth().verifyIdToken(authorizationHeader.split("Bearer ")[1]);
    const uid = decoded.uid;
    // Le code reçu par e-mail (verifyEmailCode) doit avoir été validé avant.
    if (!(await emailEstVerifie(decoded))) return refuserEmailNonVerifie(res);

    const { firstName, lastName, telephone, numeroLicence, clubId } = req.body || {};
    if (!clubId || !/^rec[A-Za-z0-9]{14}$/.test(clubId)) {
      return res.status(400).json({ success: false, error: "Club invalide" });
    }

    // Le club doit exister, et ne pas être déjà lié à un coach dans Airtable
    // (coachs plus anciens que Firestore). Lu hors transaction : Airtable n'en
    // gère pas, mais ce lien n'est écrit qu'après coup par syncCoachToAirtableV2.
    const base = new Airtable({ apiKey: process.env.AIRTABLE_SECRET_KEY, requestTimeout: 10000 })
      .base(process.env.AIRTABLE_BASE_ID_SECURE);
    let clubRecord;
    try {
      clubRecord = await base("Club").find(clubId);
    } catch (err) {
      if (err.statusCode === 404) return res.status(400).json({ success: false, error: "Club introuvable" });
      throw err;
    }
    const clubName = clubRecord.fields["Nom du club"] ? String(clubRecord.fields["Nom du club"]) : "";
    const coachsAirtable = Array.isArray(clubRecord.fields["Coach"]) ? clubRecord.fields["Coach"] : [];

    const db = admin.firestore();
    const claimRef = db.doc(`clubClaims/${clubId}`);
    const coachRef = db.doc(`coaches/${uid}`);
    const autresCoachsDuClub = db.collection("coaches").where("clubId", "==", clubId).limit(5);

    const CLUB_DEJA_PRIS = "CLUB_DEJA_PRIS";
    const COMPTE_EXISTANT = "COMPTE_EXISTANT";

    await db.runTransaction(async (tx) => {
      const [claimSnap, coachSnap, autresSnap] = await Promise.all([
        tx.get(claimRef), tx.get(coachRef), tx.get(autresCoachsDuClub),
      ]);

      // Rejeu d'une inscription déjà réussie (ex : réponse perdue sur le réseau)
      if (coachSnap.exists) {
        if (coachSnap.get("clubId") === clubId) return;
        throw new Error(COMPTE_EXISTANT);
      }

      const prisParVerrou = claimSnap.exists && claimSnap.get("uid") !== uid;
      const prisParCoachExistant = autresSnap.docs.some((d) => d.id !== uid);
      if (prisParVerrou || prisParCoachExistant || coachsAirtable.length > 0) {
        throw new Error(CLUB_DEJA_PRIS);
      }

      const now = new Date().toISOString();
      tx.set(claimRef, { uid, createdAt: now });
      // Même forme que l'ancien createCoachFirestore : lue par syncCoachToAirtableV2
      tx.set(coachRef, {
        firstName: firstName || "",
        lastName: lastName || "",
        email: decoded.email || "",
        telephone: telephone || "",
        numeroLicence: numeroLicence || "",
        clubId,
        clubName,
        createdAt: now,
      });
    });

    return res.status(200).json({ success: true, clubName });

  } catch (error) {
    if (error.message === "CLUB_DEJA_PRIS") {
      return res.status(409).json({
        success: false,
        code: "CLUB_DEJA_PRIS",
        error: "Ce club est déjà rattaché à un coach.",
      });
    }
    if (error.message === "COMPTE_EXISTANT") {
      return res.status(409).json({
        success: false,
        code: "COMPTE_EXISTANT",
        error: "Un profil coach existe déjà pour ce compte.",
      });
    }
    console.error("❌ Erreur registerCoach:", error.response ? JSON.stringify(error.response.data) : error.message);
    return res.status(500).json({ success: false, error: "Erreur interne du serveur" });
  }
});

// ===== CLOUD FUNCTION v2: syncCoachToAirtableV2 =====
exports.syncCoachToAirtableV2 = onDocumentCreated({
  document: 'coaches/{coachId}',
  secrets: ["AIRTABLE_SECRET_KEY", "AIRTABLE_BASE_ID_SECURE"]
}, async (event) => {
  const coachId = event.params.coachId;
  const coachData = event.data.data();
  const coachRef = admin.firestore().doc(`coaches/${coachId}`);
  try {
    const apiKey = process.env.AIRTABLE_SECRET_KEY;
    const baseId = process.env.AIRTABLE_BASE_ID_SECURE;
    const clubArray = coachData.clubId ? [String(coachData.clubId)] : [];
    const finalFirstName = coachData.prenom || coachData.firstName || '';
    const finalLastName = coachData.nom || coachData.lastName || '';
    const finalTelephone = coachData.telephone || coachData.phone || '';
    const finalLicence = coachData.numeroLicence || '';
    const response = await axios.post(`https://api.airtable.com/v0/${baseId}/Coach`, { fields: { 'Email': coachData.email || '', 'Nom': finalLastName, 'Prénom': finalFirstName, 'Téléphone': String(finalTelephone), 'Numéro d\'affiliation': String(finalLicence), 'Club': clubArray, 'Firebase UID': coachId } }, { headers: { Authorization: `Bearer ${apiKey}` }, timeout: 10000 });
    await coachRef.update({
      airtableRecordId: response.data.id,
      airtableSyncStatus: 'ok',
      airtableSyncError: admin.firestore.FieldValue.delete(),
    });
    await invaliderFicheCoach(coachId);
  } catch (error) {
    const details = error.response ? JSON.stringify(error.response.data) : error.message;
    // Log structuré, filtrable dans Cloud Logging (jsonPayload.event="AIRTABLE_SYNC_FAILED")
    // pour y brancher une alerte basée sur les logs.
    // Seuls le statut HTTP et le type d'erreur Airtable sont journalisés : la
    // réponse brute peut citer les valeurs envoyées (e-mail, téléphone).
    const statut = error.response ? error.response.status : null;
    const erreurAirtable = error.response && error.response.data ? error.response.data.error : null;
    const type = (erreurAirtable && typeof erreurAirtable === 'object' ? erreurAirtable.type : erreurAirtable)
      || error.code || 'INCONNU';
    logger.error(`❌ Coach ${uidCourt(coachId)}… non synchronisé vers Airtable : ${statut || 'sans réponse'} ${type}`, {
      event: 'AIRTABLE_SYNC_FAILED',
      coachId: uidCourt(coachId),
      clubId: coachData.clubId || '',
      statut,
      type: String(type),
    });
    // Trace sur le document : les coachs désynchronisés se retrouvent avec
    // un filtre airtableSyncStatus == "error" dans Firestore.
    try {
      await coachRef.update({
        airtableSyncStatus: 'error',
        airtableSyncError: String(details).slice(0, 1000),
        airtableSyncFailedAt: new Date().toISOString(),
      });
    } catch (updateError) {
      console.error('❌ Impossible de marquer l\'échec de synchro sur le coach', coachId, updateError.message);
    }
  }
});

// ===== CLOUD FUNCTION v2: syncTelephoneCoach (n° 23) =====
// Les apps (1.0.5 et suivantes) écrivent le téléphone dans coaches/{uid}
// seulement. Ce déclencheur reporte le numéro dans la fiche Coach Airtable.
// - Ne fait rien si `telephone` n'a pas changé (avatar, jeton push…).
// - Écrit la valeur actuelle du document, pas celle de l'événement : si deux
//   modifications arrivent dans le désordre, Airtable garde la dernière.
// - Exige un compte Auth à l'e-mail vérifié (comme le lot 0).
// - Fiche retrouvée par son « Firebase UID » (écrit par le serveur seul), jamais
//   par l'airtableRecordId du document Firestore.
// - N'écrit pas dans coaches/{uid} : pas de boucle.
// - Pas de nouvel essai automatique : en cas d'échec, l'erreur est journalisée
//   (TELEPHONE_SYNC_ECHEC) ; réenregistrer le numéro dans l'app suffit, ou
//   scripts/rattrapageTelephones.js.
// Les journaux ne contiennent ni le numéro ni l'uid.
exports.syncTelephoneCoach = onDocumentUpdated({
  document: 'coaches/{coachId}',
  secrets: ["AIRTABLE_SECRET_KEY", "AIRTABLE_BASE_ID_SECURE"]
}, async (event) => {
  const uid = event.params.coachId;
  const avant = (event.data && event.data.before && event.data.before.data()) || {};
  const apres = (event.data && event.data.after && event.data.after.data()) || {};
  if (avant.telephone === apres.telephone) return;

  const refus = (raison) => logger.warn(`⚠️ syncTelephoneCoach : fiche Coach non mise à jour (${raison})`, { event: "TELEPHONE_SYNC_REFUSE", raison });
  let telephone;
  // Le message d'Airtable peut citer la valeur refusée : numéro et uid retirés
  const masquer = (texte) => {
    let t = String(texte).split(uid).join("<uid>");
    if (telephone && telephone.valeur) t = t.split(telephone.valeur).join("<numéro>");
    return t.slice(0, 300);
  };
  const echec = (etape, err, airtableRecordId = null) => logger.error(`❌ syncTelephoneCoach : fiche Coach non mise à jour (${etape})`, {
    event: "TELEPHONE_SYNC_ECHEC", etape, airtableRecordId,
    code: err.statusCode || err.code || null,
    erreur: masquer(err.message || err),
  });

  let user;
  try {
    const snap = await admin.firestore().doc(`coaches/${uid}`).get();
    if (!snap.exists) return;
    telephone = telephoneCoach.normaliserTelephone(snap.get("telephone"));
    if (!telephone.valide) { refus("FORMAT"); return; }
    user = await admin.auth().getUser(uid);
  } catch (err) {
    if (err.code === "auth/user-not-found") { refus("COMPTE_ABSENT"); return; }
    echec("LECTURE", err);
    return;
  }
  if (!user.emailVerified) { refus("EMAIL_NON_VERIFIE"); return; }

  const base = creerBaseAirtable();
  let ficheId = null;
  try {
    const choix = telephoneCoach.choisirFicheCoach(await telephoneCoach.lireFichesCoachParUid(base, uid), uid, user.email);
    if (!choix.fiche) { refus(choix.raison); return; }
    ficheId = choix.fiche.id;
    if (telephoneCoach.telephonesEgaux((choix.fiche.fields || {})["Téléphone"], telephone.valeur)) return;
    await base("Coach").update(ficheId, { "Téléphone": telephoneCoach.valeurAirtable(telephone.valeur) });
  } catch (err) {
    echec("AIRTABLE", err, ficheId);
    return;
  }
  // getCoachProfile lit le téléphone dans la fiche : le cache doit être relu
  await invaliderFicheCoach(uid);
});

// ===== CLOUD FUNCTION v2: addBoxeurEnAttente =====
exports.addBoxeurEnAttente = onRequest({
  region: "europe-west9",
  secrets: ["AIRTABLE_SECRET_KEY", "AIRTABLE_BASE_ID_SECURE"]
}, async (req, res) => {
  res.set("Access-Control-Allow-Origin", "*");
  if (req.method === "OPTIONS") { res.set("Access-Control-Allow-Methods", "POST"); res.set("Access-Control-Allow-Headers", "Content-Type, Authorization"); return res.status(204).send(""); }
  try {
    const base = creerBaseAirtable();
    // 403 si aucune fiche Coach : on ne crée plus de boxeur orphelin.
    const auth = await authentifierCoach(req, res, base);
    if (!auth) return;
    const firebaseUID = auth.uid;
    const airtableCoachId = auth.coach.id;
    // Club tiré de la fiche du coach ; le clubId éventuellement envoyé par l'app est ignoré.
    const clubsCoach = Array.isArray(auth.coach.fields["Club"]) ? auth.coach.fields["Club"] : [];
    const clubId = clubsCoach[0] || null;
    const { nom, prenom, dateNaissance, sexe, categoriePoids, poids, niveau, numeroLicence, photoLicenceBase64, photoBoxeurBase64, victoires, defaites, nuls, ko } = req.body || {};
    // Format et taille contrôlés avant toute écriture (A8) : 400, rien créé.
    const photos = imagesRecues.lireImages({ photoLicence: photoLicenceBase64, photoBoxeur: photoBoxeurBase64 });
    if (!photos.ok) return imagesRecues.refuserImage(res, photos);
    let photoUrl = null;
    // Un échec d'envoi reste sans effet sur la création (journalisé) : à revoir à l'étape B4 (n° 15).
    if (photos.images.photoLicence) { try { photoUrl = await enregistrerPhotoPrivee(photos.images.photoLicence, "licences", firebaseUID, "addBoxeurEnAttente"); } catch (photoError) { /* journalisé */ } }
    let photoBoxeurUrl = null;
    if (photos.images.photoBoxeur) { try { photoBoxeurUrl = await enregistrerPhotoPrivee(photos.images.photoBoxeur, "boxeurs", firebaseUID, "addBoxeurEnAttente"); } catch (photoError) { /* journalisé */ } }
   const record = await base("Boxeurs en attente").create({
  "Nom": nom || "",
  "Prénom": prenom || "",
  "Date de naissance": dateNaissance ? (() => { const parts = dateNaissance.split('/'); if (parts.length === 3) return `${parts[2]}-${parts[1]}-${parts[0]}`; return dateNaissance; })() : "",
  "Sexe": sexe || "",
  "Catégorie de poids": categoriePoids || "",
  "Poids": poids ? parseFloat(poids) : null,
  "Niveau": niveau || "",
  "Numéro de licence": numeroLicence ? parseInt(numeroLicence) : null,
  "Liaison vers Club": clubId ? [clubId] : [],
  "Liaison vers Coach": [airtableCoachId],
  "Photo de la licence": photoUrl ? [{ url: photoUrl }] : [],
  "Photo du boxeur": photoBoxeurUrl ? [{ url: photoBoxeurUrl }] : [],
  "Victoires": victoires || 0,
  "Défaites": defaites || 0,
  "Nuls": nuls || 0,
  "K.O": ko || 0,
  "Statut de validation": "En attente", // ✅ ajouté
});
    return res.status(200).json({ success: true, id: record.id });
  } catch (error) {
    console.error("Erreur addBoxeurEnAttente:", error.response ? error.response.data : error.message);
    return res.status(500).json({ error: "Erreur interne du serveur" });
  }
});

// ===== CLOUD FUNCTION v2: getCoachProfile =====
exports.getCoachProfile = onRequest({
  secrets: ["AIRTABLE_SECRET_KEY", "AIRTABLE_BASE_ID_SECURE"],
  minInstances: 1, 
}, async (req, res) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') { res.status(204).send(''); return; }
  try {
    const authHeader = req.headers['authorization'] || req.headers['Authorization'] || '';
    if (!authHeader || !authHeader.startsWith('Bearer ')) return res.status(401).json({ success: false, error: 'Token manquant' });
    // Identité et fiche : authentifierCoach (la fiche est déjà lue, pas de 2e appel Airtable)
    const auth = await authentifierCoach(req, res, creerBaseAirtable());
    if (!auth) return;
    const f = auth.coach.fields || {};
    const profile = { nom: f['Nom'] || '', prenom: f['Prénom'] || '', telephone: f['Téléphone'] || '', nomClub: f['Nom du club (from Club 2)'] ? f['Nom du club (from Club 2)'][0] : '', adresse: f['Adresse (from Club 2)'] ? f['Adresse (from Club 2)'][0] : '', affiliation: f['Numéro d\'affiliation'] || '' };
    return res.status(200).json({ success: true, profile });
  } catch (error) {
    console.error('❌ Erreur getCoachProfile:', error.response ? error.response.data : error.message);
    return res.status(500).json({ success: false, error: error.message });
  }
});

// ===== CLOUD FUNCTION v2: deleteCoachAccount =====
exports.deleteCoachAccount = onRequest({
  secrets: ["AIRTABLE_SECRET_KEY", "AIRTABLE_BASE_ID_SECURE"]
}, async (req, res) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Methods', 'DELETE, POST, OPTIONS');
  res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') { res.status(204).send(''); return; }
  try {
    const base = creerBaseAirtable();
    // ficheObligatoire: false : un coach sans fiche Airtable (synchro échouée)
    // doit quand même pouvoir supprimer son compte Firebase.
    // emailNonVerifieAccepte : un compte non vérifié peut se supprimer, mais
    // authentifierCoach ne lui associe alors aucune fiche (coach = null) : seuls
    // son compte Auth et coaches/{uid} sont supprimés, jamais de données Airtable
    // retrouvées par une adresse qu'il n'a pas prouvée.
    const auth = await authentifierCoach(req, res, base, { ficheObligatoire: false, emailNonVerifieAccepte: true });
    if (!auth) return;
    const uid = auth.uid;
    // Identifiant Airtable tiré de la fiche retrouvée par l'e-mail du jeton,
    // jamais de coaches/{uid}.airtableRecordId (modifiable par l'app).
    const airtableCoachId = auth.coach ? auth.coach.id : null;
    if (airtableCoachId) {
      try {
        // Préfiltre par e-mail, puis contrôle exact sur l'ID de la fiche liée :
        // ARRAYJOIN d'un champ lien renvoie les e-mails, pas les IDs.
        const candidats = await base("Boxeurs en attente").select({
          filterByFormula: `FIND("${echapperFormule(auth.email)}", LOWER(ARRAYJOIN({Liaison vers Coach})))`,
          fields: ["Liaison vers Coach"],
        }).all();
        const boxeurs = candidats.filter((r) => ((r.fields || {})["Liaison vers Coach"] || []).includes(airtableCoachId));
        for (const boxeur of boxeurs) { await base("Boxeurs en attente").destroy(boxeur.id); }
        await base("Coach").destroy(airtableCoachId);
      } catch (airtableError) { console.error('❌ Erreur suppression Airtable:', airtableError.message); }
    }
    // Fiche supprimée (ou en partie) : plus de cache pour ce compte, dans aucune instance
    await invaliderFicheCoach(uid);
    await admin.firestore().doc(`coaches/${uid}`).delete();
    await admin.auth().deleteUser(uid);
    return res.status(200).json({ success: true });
  } catch (error) {
    console.error('❌ Erreur deleteCoachAccount:', error.message);
    return res.status(500).json({ success: false, error: error.message });
  }
});

// ===== CLOUD FUNCTION v2: retrouverEmailOublie =====
// « E-mail oublié » sur l'écran de connexion, sans compte connecté : prénom +
// téléphone → identifiant de connexion masqué. Remplace la requête Firestore
// que faisait l'app, interdite par les règles (lecture réservée au propriétaire).
// Ne renvoie jamais l'adresse complète ni aucun autre champ.
const masquerEmail = (email) => {
  if (!email || !email.includes("@")) return "";
  const [local, domaine] = email.split("@");
  return `${local.slice(0, 3)}${"*".repeat(Math.max(local.length - 3, 2))}@${domaine}`;
};

exports.retrouverEmailOublie = onRequest({}, async (req, res) => {
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.status(204).send("");
  if (req.method !== "POST") return res.status(405).json({ success: false, error: "Méthode non autorisée" });

  const prenom = typeof req.body?.prenom === "string" ? req.body.prenom.trim() : "";
  const telephone = typeof req.body?.telephone === "string" ? req.body.telephone.trim() : "";
  if (!prenom || !telephone || prenom.length > 100 || telephone.length > 30) {
    return res.status(400).json({ success: false, error: "Prénom et téléphone requis" });
  }

  try {
    // Même recherche que l'ancienne version de l'app (égalité exacte).
    const snap = await admin.firestore().collection("coaches")
      .where("firstName", "==", prenom)
      .where("telephone", "==", telephone)
      .limit(1)
      .get();
    if (snap.empty) return res.status(200).json({ success: true, trouve: false });

    // L'identifiant de connexion est l'e-mail Firebase Auth ; celui du
    // document Firestore peut être en retard sur lui.
    const docCoach = snap.docs[0];
    let email = "";
    try {
      email = (await admin.auth().getUser(docCoach.id)).email || "";
    } catch (err) {
      if (err.code !== "auth/user-not-found") throw err;
    }
    if (!email) email = docCoach.get("email") || "";
    if (!email) return res.status(200).json({ success: true, trouve: false });

    return res.status(200).json({ success: true, trouve: true, emailMasque: masquerEmail(email) });
  } catch (error) {
    console.error("❌ Erreur retrouverEmailOublie:", error.message);
    return res.status(500).json({ success: false, error: "Erreur interne du serveur" });
  }
});

// ===== CLOUD FUNCTION v2: changerEmailCoach =====
// Change l'e-mail du coach à trois endroits : Firebase Auth, coaches/{uid}.email
// et la fiche Coach Airtable. Remplace updateEmail + updateDoc côté app, dont la
// seconde étape est interdite par les règles et laissait les adresses diverger.
// Exige une connexion récente : l'app réauthentifie le coach avec son mot de
// passe juste avant l'appel. Appelée avec l'adresse actuelle, elle resynchronise
// Firestore et Airtable (cas d'un coach déjà divergent).
// Changer l'e-mail Auth révoque les sessions : l'app doit se reconnecter avec la
// nouvelle adresse après le succès.
const EMAIL_REGEX = /^[^\s@"\\]+@[^\s@"\\]+\.[^\s@"\\]+$/;
const DELAI_REAUTH_SECONDES = 5 * 60;
// Changement d'e-mail fermé en production (aucune variable définie). Les tests
// l'ouvrent avec CHANGEMENT_EMAIL_OUVERT=1 pour continuer à couvrir le code.
const changementEmailOuvert = () => process.env.CHANGEMENT_EMAIL_OUVERT === "1";

exports.changerEmailCoach = onRequest({
  secrets: ["AIRTABLE_SECRET_KEY", "AIRTABLE_BASE_ID_SECURE"]
}, async (req, res) => {
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") return res.status(204).send("");
  if (req.method !== "POST") return res.status(405).json({ success: false, error: "Méthode non autorisée" });

  try {
    const base = creerBaseAirtable();
    // ficheObligatoire: false : un coach sans fiche Airtable (synchro échouée)
    // peut quand même changer son adresse de connexion.
    const auth = await authentifierCoach(req, res, base, { ficheObligatoire: false });
    if (!auth) return;
    const { uid } = auth;

    // Fermé tant que l'app ne sait pas faire vérifier la nouvelle adresse
    // (1.0.6) : le changement remet emailVerified à false, ce qui couperait
    // l'accès du coach. Le code ci-dessous reste prêt pour la réouverture.
    if (!changementEmailOuvert()) {
      return res.status(403).json({
        success: false,
        code: "CHANGEMENT_EMAIL_INDISPONIBLE",
        error: "Le changement d'adresse sera bientôt disponible. En attendant, contactez-nous : hitting.contact@gmail.com",
      });
    }

    if (Date.now() / 1000 - auth.authTime > DELAI_REAUTH_SECONDES) {
      return res.status(401).json({ success: false, code: "REAUTH_REQUISE", error: "Reconnectez-vous avant de changer d'e-mail" });
    }

    const nouvelEmail = String(req.body?.nouvelEmail || "").trim().toLowerCase();
    if (nouvelEmail.length > 254 || !EMAIL_REGEX.test(nouvelEmail)) {
      return res.status(400).json({ success: false, error: "Adresse e-mail invalide" });
    }

    const utilisateur = await admin.auth().getUser(uid);
    const ancienEmail = String(utilisateur.email || "").trim().toLowerCase();
    const ancienEmailVerifie = !!utilisateur.emailVerified;
    const authAChanger = nouvelEmail !== ancienEmail;

    // 1. Firebase Auth : l'étape qui échoue le plus souvent (adresse déjà prise),
    //    donc la première, avant d'avoir touché au reste.
    if (authAChanger) {
      try {
        await admin.auth().updateUser(uid, { email: nouvelEmail, emailVerified: false });
      } catch (err) {
        if (err.code === "auth/email-already-exists") {
          return res.status(409).json({ success: false, code: "EMAIL_DEJA_UTILISE", error: "Cette adresse est déjà utilisée par un autre compte" });
        }
        if (err.code === "auth/invalid-email") {
          return res.status(400).json({ success: false, error: "Adresse e-mail invalide" });
        }
        throw err;
      }
    }

    // 2 et 3. Firestore puis Airtable. En cas d'échec, on remet l'ancienne
    //    adresse dans Auth pour ne pas créer de divergence.
    const coachRef = admin.firestore().doc(`coaches/${uid}`);
    const ancienDoc = await coachRef.get();
    const ancienEmailFirestore = ancienDoc.exists ? (ancienDoc.get("email") || "") : null;
    try {
      if (ancienDoc.exists) await coachRef.update({ email: nouvelEmail });
      if (auth.coach) await base("Coach").update(auth.coach.id, { Email: nouvelEmail });
    } catch (err) {
      console.error("❌ changerEmailCoach: synchro Firestore / Airtable impossible:", err.message);
      try {
        if (ancienDoc.exists) await coachRef.update({ email: ancienEmailFirestore });
        if (authAChanger) await admin.auth().updateUser(uid, { email: ancienEmail, emailVerified: ancienEmailVerifie });
      } catch (rollbackError) {
        logger.error(`❌ Changement d'e-mail de ${uidCourt(uid)}… à moitié fait (@${domaineEmail(ancienEmail)} → @${domaineEmail(nouvelEmail)}), retour arrière impossible`, {
          event: "COACH_EMAIL_DIVERGENT", uid: uidCourt(uid),
          domaineAncien: domaineEmail(ancienEmail), domaineNouveau: domaineEmail(nouvelEmail),
          erreur: err.message, erreurRetour: rollbackError.message,
        });
      }
      return res.status(502).json({ success: false, error: "Le changement d'e-mail n'a pas pu être enregistré. Réessayez." });
    }

    // Fiche Coach modifiée (Email) : cache invalidé dans toutes les instances
    await invaliderFicheCoach(uid);
    logger.info(`✅ E-mail du coach ${uidCourt(uid)}… changé`, {
      event: "COACH_EMAIL_CHANGE", uid: uidCourt(uid),
      domaineAncien: domaineEmail(ancienEmail), domaineNouveau: domaineEmail(nouvelEmail),
    });
    return res.status(200).json({ success: true, email: nouvelEmail, reconnexionRequise: authAChanger });
  } catch (error) {
    console.error("❌ Erreur changerEmailCoach:", error.message);
    return res.status(500).json({ success: false, error: "Erreur interne du serveur" });
  }
});

// ===== CLOUD FUNCTION v2: getBoxeurs =====
exports.getBoxeurs = onRequest({
  secrets: ["AIRTABLE_SECRET_KEY", "AIRTABLE_BASE_ID_SECURE"]
}, async (req, res) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') { res.status(204).send(''); return; }
  try {
    const auth = await authentifierCoach(req, res, creerBaseAirtable());
    if (!auth) return;
    const coachId = auth.coach.id;
    // Préfiltre par e-mail (ARRAYJOIN d'un lien renvoie les e-mails des coachs),
    // puis contrôle exact sur l'ID de la fiche Coach : FIND seul accepterait
    // aussi « ba@club.fr » pour « a@club.fr ».
    const emailFormule = echapperFormule(auth.email);
    const estAuCoach = (champ) => (record) => ((record.fields || {})[champ] || []).includes(coachId);

    // Tous les accès Airtable sont isolés dans leur propre try/catch : en cas
    // de lenteur / indisponibilité d'Airtable, on renvoie une réponse JSON
    // structurée en ~10 s au lieu de laisser la fonction tourner jusqu'au
    // timeout plateforme (60 s) — le client resterait alors bloqué sur le spinner.
    // (L'appel « test » préalable à Airtable est supprimé : le délai de 10 s
    // est porté par chaque requête du client ci-dessous.)
    let boxeurs = [];
    let boxeursEnAttente = [];
    try {
      const base = new Airtable({ apiKey: process.env.AIRTABLE_SECRET_KEY, requestTimeout: 10000 }).base(process.env.AIRTABLE_BASE_ID_SECURE);

      // Boxeurs validés
      const records = (await base('Boxeurs').select({
        filterByFormula: `FIND("${emailFormule}", LOWER(ARRAYJOIN({Coach})))`,
      }).all()).filter(estAuCoach('Coach'));
      boxeurs = records.map(record => {
        const f = record.fields || {};
        return { id: record.id, nom: f['Nom du boxeur'] || '', prenom: f['Prénom'] || '', sexe: f['Sexe'] || '', poids: f['Poids'] || 0, categoriePoids: f['Catégorie de poids'] || '', categorie: f['Catégorie'] || '', dateNaissance: f['Date de naissance'] || '', vic: f['Victoires '] || 0, def: f['Défaites '] || 0, nuls: f['Nuls '] || 0, ko: f['KO '] || 0, photo: f['Photo du boxeur'] ? f['Photo du boxeur'][0]?.url : null, enAttente: false };
      });

      // Combats enregistrés sur Hitting. vic/def/nuls/ko restent le palmarès
      // hors Hitting (valeurs du formulaire d'édition) ; les compteurs *Hitting
      // s'ajoutent à côté, l'app fait la somme pour l'affichage.
      // Ces lectures supplémentaires ne doivent jamais faire échouer la liste :
      // en cas d'erreur ou de timeout (10 s par requête via `base`), on renvoie
      // les boxeurs avec des compteurs Hitting à 0.
      let statsHitting = new Map();
      try {
        statsHitting = await calculerStatsHittingParBoxeur(base, new Set(boxeurs.map((b) => b.id)));
      } catch (statsError) {
        console.error(
          '❌ [getBoxeurs] Compteurs Hitting indisponibles, renvoyés à 0:',
          statsError.response ? JSON.stringify(statsError.response.data) : statsError.message,
        );
      }
      boxeurs = boxeurs.map((b) => ({
        ...b,
        ...(statsHitting.get(b.id) || { vicHitting: 0, defHitting: 0, nulsHitting: 0, koHitting: 0 }),
      }));

      // Boxeurs en attente de validation ou refusés : les refusés restent
      // visibles pour que le coach puisse corriger et renvoyer sa demande.
      const recordsEnAttente = (await base('Boxeurs en attente').select({
        filterByFormula: `AND(FIND("${emailFormule}", LOWER(ARRAYJOIN({Liaison vers Coach}))), OR({Statut de validation} = "En attente", {Statut de validation} = "Refusé"))`
      }).all()).filter(estAuCoach('Liaison vers Coach'));
      boxeursEnAttente = recordsEnAttente.map(record => {
        const f = record.fields || {};
        const refuse = f['Statut de validation'] === 'Refusé';
        return {
          id: record.id,
          nom: f['Nom'] || '',
          prenom: f['Prénom'] || '',
          sexe: f['Sexe'] || '',
          poids: f['Poids'] || 0,
          categoriePoids: f['Catégorie de poids'] || '',
          categorie: f['Catégorie'] || '',
          dateNaissance: f['Date de naissance'] || '',
          vic: f['Victoires'] || 0,
          def: f['Défaites'] || 0,
          nuls: f['Nuls'] || 0,
          ko: f['K.O'] || 0,
          photo: f['Photo du boxeur'] ? f['Photo du boxeur'][0]?.url : null,
          // Champs nécessaires pour préremplir le formulaire de renvoi
          niveau: f['Niveau'] || '',
          numeroLicence: f['Numéro de licence'] != null ? String(f['Numéro de licence']) : '',
          photoLicence: f['Photo de la licence'] ? f['Photo de la licence'][0]?.url : null,
          // enAttente reste vrai pour les refusés : les versions de l'app qui
          // ne connaissent pas `refuse` les affichent ainsi grisées et inertes
          // (et non comme des boxeurs validés modifiables).
          enAttente: true,
          refuse,
          motifRefus: refuse ? (f['Motif du refus'] || '') : '',
        };
      });
    } catch (airtableError) {
      const isTimeout =
        airtableError?.code === 'ECONNABORTED' ||
        airtableError?.code === 'ETIMEDOUT' ||
        /timeout/i.test(airtableError?.message || '');
      console.error(
        '❌ [getBoxeurs] Airtable indisponible:',
        airtableError.response ? JSON.stringify(airtableError.response.data) : airtableError.message,
      );
      return res.status(504).json({
        success: false,
        error: isTimeout
          ? 'Airtable ne répond pas (timeout). Réessayez dans un instant.'
          : 'Impossible de récupérer les boxeurs depuis Airtable.',
        code: isTimeout ? 'AIRTABLE_TIMEOUT' : 'AIRTABLE_ERROR',
      });
    }

    return res.status(200).json({ success: true, boxeurs: [...boxeursEnAttente, ...boxeurs] });
  } catch (error) {
    console.error('❌ Erreur getBoxeurs:', error.response ? JSON.stringify(error.response.data) : error.message);
    return res.status(500).json({ success: false, error: error.message });
  }
});

// ===== CLOUD FUNCTION v2: updateBoxeur =====
exports.updateBoxeur = onRequest({
  region: "europe-west9",
  secrets: ["AIRTABLE_SECRET_KEY", "AIRTABLE_BASE_ID_SECURE"]
}, async (req, res) => {
  res.set("Access-Control-Allow-Origin", "*");
  if (req.method === "OPTIONS") { res.set("Access-Control-Allow-Methods", "POST"); res.set("Access-Control-Allow-Headers", "Content-Type, Authorization"); return res.status(204).send(""); }
  try {
    const base = creerBaseAirtable();
    const auth = await authentifierCoach(req, res, base);
    if (!auth) return;
    const firebaseUID = auth.uid;
    const { boxeurId, nom, prenom, victoires, defaites, nuls, ko, photoBoxeurBase64 } = req.body || {};
    if (!estIdAirtable(boxeurId)) return res.status(400).json({ error: "boxeurId manquant ou invalide" });

    // Le boxeur doit être lié au coach connecté (lien Boxeurs.Coach, celui
    // qu'utilise getBoxeurs pour afficher la liste). Vérifié avant tout envoi de photo.
    let boxeurRecord;
    try {
      boxeurRecord = await base("Boxeurs").find(boxeurId);
    } catch (findError) {
      if (findError.statusCode === 404) return res.status(404).json({ error: "Boxeur introuvable" });
      throw findError;
    }
    const coachsDuBoxeur = Array.isArray((boxeurRecord.fields || {})["Coach"]) ? boxeurRecord.fields["Coach"] : [];
    if (!coachsDuBoxeur.includes(auth.coach.id)) return res.status(403).json({ error: "Ce boxeur n'appartient pas à ce coach" });

    // Format et taille contrôlés avant toute écriture (A8) : 400, rien modifié.
    const photos = imagesRecues.lireImages({ photoBoxeur: photoBoxeurBase64 });
    if (!photos.ok) return imagesRecues.refuserImage(res, photos);
    let photoBoxeurUrl = null;
    if (photos.images.photoBoxeur) { try { photoBoxeurUrl = await enregistrerPhotoPrivee(photos.images.photoBoxeur, "boxeurs", firebaseUID, "updateBoxeur"); } catch (photoError) { /* journalisé ; échec sans effet, à revoir à l'étape B4 */ } }
    const fields = {};
    if (nom !== undefined) fields["Nom du boxeur"] = nom;
    if (prenom !== undefined) fields["Prénom"] = prenom;
    if (victoires !== undefined) fields["Victoires "] = parseInt(victoires) || 0;
    if (defaites !== undefined) fields["Défaites "] = parseInt(defaites) || 0;
    if (nuls !== undefined) fields["Nuls "] = parseInt(nuls) || 0;
    if (ko !== undefined) fields["KO "] = parseInt(ko) || 0;
    if (photoBoxeurUrl) fields["Photo du boxeur"] = [{ url: photoBoxeurUrl }];
    const apiKey = process.env.AIRTABLE_SECRET_KEY;
    const baseId = process.env.AIRTABLE_BASE_ID_SECURE;
    await axios.patch(`https://api.airtable.com/v0/${baseId}/Boxeurs/${boxeurId}`, { fields }, { headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" }, timeout: 10000 });
    return res.status(200).json({ success: true });
  } catch (error) {
    console.error("❌ Erreur updateBoxeur:", error.response ? error.response.data : error.message);
    return res.status(500).json({ error: "Erreur interne du serveur" });
  }
});

// ===== CLOUD FUNCTION v2: resoumettreBoxeur =====
// Le coach corrige une fiche refusée de « Boxeurs en attente » et la renvoie
// en validation. On met à jour la même fiche (pas de doublon), on repasse le
// statut à « En attente » et on efface le motif du refus.
// Seules les fiches refusées appartenant au coach connecté sont modifiables.
exports.resoumettreBoxeur = onRequest({
  region: "europe-west9",
  secrets: ["AIRTABLE_SECRET_KEY", "AIRTABLE_BASE_ID_SECURE"]
}, async (req, res) => {
  res.set("Access-Control-Allow-Origin", "*");
  if (req.method === "OPTIONS") { res.set("Access-Control-Allow-Methods", "POST"); res.set("Access-Control-Allow-Headers", "Content-Type, Authorization"); return res.status(204).send(""); }
  if (req.method !== "POST") return res.status(405).json({ error: "Méthode non autorisée" });
  const authorizationHeader = req.headers.authorization;
  if (!authorizationHeader || !authorizationHeader.startsWith("Bearer ")) return res.status(401).json({ error: "Non autorisé" });
  try {
    // Identité : jeton + fiche Coach Airtable (authentifierCoach), plus coaches/{uid}.
    const auth = await authentifierCoach(req, res, creerBaseAirtable());
    if (!auth) return;
    const firebaseUID = auth.uid;
    const { boxeurId, nom, prenom, dateNaissance, sexe, categoriePoids, poids, niveau, numeroLicence, photoLicenceBase64, photoBoxeurBase64, victoires, defaites, nuls, ko } = req.body || {};
    if (!boxeurId || typeof boxeurId !== "string") return res.status(400).json({ error: "boxeurId manquant" });

    const airtableCoachId = auth.coach.id;

    const base = new Airtable({ apiKey: process.env.AIRTABLE_SECRET_KEY, requestTimeout: 10000 }).base(process.env.AIRTABLE_BASE_ID_SECURE);

    // La fiche doit exister, appartenir au coach connecté et être refusée
    let existing;
    try {
      existing = await base("Boxeurs en attente").find(boxeurId);
    } catch (findError) {
      if (findError.statusCode === 404) return res.status(404).json({ error: "Fiche introuvable" });
      throw findError;
    }
    const existingFields = existing.fields || {};
    const coachIds = Array.isArray(existingFields["Liaison vers Coach"]) ? existingFields["Liaison vers Coach"] : [];
    if (!coachIds.includes(airtableCoachId)) return res.status(403).json({ error: "Cette fiche n'appartient pas à ce coach" });
    if (existingFields["Statut de validation"] !== "Refusé") return res.status(409).json({ error: "Seule une fiche refusée peut être renvoyée" });

    // Photos : remplacées seulement si le coach en a choisi une nouvelle,
    // sinon on n'envoie pas le champ et Airtable garde la photo existante.
    // Une erreur d'envoi remonte (réponse 500), comme avant.
    // Format et taille contrôlés avant toute écriture (A8) : 400, rien modifié.
    const photos = imagesRecues.lireImages({ photoLicence: photoLicenceBase64, photoBoxeur: photoBoxeurBase64 });
    if (!photos.ok) return imagesRecues.refuserImage(res, photos);
    const uploadPhoto = (image, dossier) => enregistrerPhotoPrivee(image, dossier, firebaseUID, "resoumettreBoxeur");

    const fields = {
      "Nom": nom || "",
      "Prénom": prenom || "",
      "Date de naissance": dateNaissance ? (() => { const parts = dateNaissance.split('/'); if (parts.length === 3) return `${parts[2]}-${parts[1]}-${parts[0]}`; return dateNaissance; })() : "",
      "Sexe": sexe || "",
      "Catégorie de poids": categoriePoids || "",
      "Poids": poids ? parseFloat(poids) : null,
      "Niveau": niveau || "",
      "Numéro de licence": numeroLicence ? parseInt(numeroLicence) : null,
      "Victoires": victoires || 0,
      "Défaites": defaites || 0,
      "Nuls": nuls || 0,
      "K.O": ko || 0,
      "Statut de validation": "En attente",
      "Motif du refus": "",
    };
    if (photos.images.photoLicence) fields["Photo de la licence"] = [{ url: await uploadPhoto(photos.images.photoLicence, "licences") }];
    if (photos.images.photoBoxeur) fields["Photo du boxeur"] = [{ url: await uploadPhoto(photos.images.photoBoxeur, "boxeurs") }];

    await base("Boxeurs en attente").update(boxeurId, fields);
    return res.status(200).json({ success: true, id: boxeurId });
  } catch (error) {
    console.error("❌ Erreur resoumettreBoxeur:", error.response ? error.response.data : error.message);
    return res.status(500).json({ error: "Erreur interne du serveur" });
  }
});

// ===== CLOUD FUNCTION v2: addEvenement =====
exports.addEvenement = onRequest({
  region: "europe-west9",
  secrets: ["AIRTABLE_SECRET_KEY", "AIRTABLE_BASE_ID_SECURE"]
}, async (req, res) => {
  res.set("Access-Control-Allow-Origin", "*");
  if (req.method === "OPTIONS") { 
    res.set("Access-Control-Allow-Methods", "POST"); 
    res.set("Access-Control-Allow-Headers", "Content-Type, Authorization"); 
    return res.status(204).send(""); 
  }

  try {
    // Jeton, e-mail vérifié et fiche Coach : authentifierCoach. Fiche facultative
    // ici, pour garder le refus COACH_NON_INSCRIT quand coaches/{uid} manque.
    const base = creerBaseAirtable();
    const auth = await authentifierCoach(req, res, base, { ficheObligatoire: false });
    if (!auth) return;
    const firebaseUID = auth.uid;

    const data = req.body.fields || req.body;

    // On récupère les valeurs avec un fallback (au cas où les clés varient)
    const titre = data["Nom événement"] || data.titre;
    const dateHeure = data["Date et heure"] || data.dateHeure;
    const adresse = data["Adresse"] || data.adresse || data.salle;
    const prix = data["Prix d'entrée"] || data.prix;
   const contact = data["Contact"] || data.contact;
    // Affiche (A8, n° 16) : reçue en base64 et enregistrée par le serveur.
    // L'ancien envoi d'une adresse (apps 1.0.5 / 1.0.6 : adresse locale du
    // téléphone, que personne ne peut télécharger) est encore accepté, mais
    // l'adresse n'est plus transmise à Airtable : l'événement est créé sans affiche.
    const afficheBase64 = data.afficheBase64;
    const photoUrl = data["Photo du gala"] || data.photoUrl;

    if (!titre) return res.status(400).json({ error: "Le titre est obligatoire" });

    // Seul un coach inscrit publie : l'événement part « A venir », donc
    // directement sur hitting.fr via getEvenementsPublics.
    const coachDoc = await admin.firestore().doc(`coaches/${firebaseUID}`).get();
    if (!coachDoc.exists) return res.status(403).json({ success: false, code: "COACH_NON_INSCRIT", error: "Seul un coach inscrit peut publier un événement." });
    if (!auth.coach) {
      logger.warn(`⚠️ Compte ${uidCourt(firebaseUID)}… sans fiche Coach`, {
        event: "FICHE_COACH_ABSENTE", uid: uidCourt(firebaseUID), fonction: process.env.FUNCTION_TARGET || "inconnue",
      });
      return res.status(403).json({ success: false, code: "FICHE_COACH_ABSENTE", error: "Votre inscription n'est pas terminée. Contactez-nous pour la finaliser." });
    }
    // Club tiré de la fiche Coach Airtable, comme addBoxeurEnAttente ; le clubId
    // de coaches/{uid} et celui éventuellement envoyé par l'app sont ignorés.
    const clubsCoach = Array.isArray(auth.coach.fields["Club"]) ? auth.coach.fields["Club"] : [];
    const clubId = clubsCoach[0] || null;
    const clubIdFirestore = coachDoc.data()?.clubId || null;
    if (clubIdFirestore !== clubId) {
      // Divergence à corriger avec scripts/changerClubCoach.js
      logger.warn(`⚠️ coaches/${uidCourt(firebaseUID)}… : clubId différent du club de la fiche Coach`, {
        event: "COACH_CLUB_DIVERGENT", uid: uidCourt(firebaseUID), clubFiche: clubId, clubFirestore: clubIdFirestore,
      });
    }

    // Format et taille contrôlés avant toute écriture : 400, rien publié.
    const lecture = imagesRecues.lireImages({ affiche: afficheBase64 });
    if (!lecture.ok) return imagesRecues.refuserImage(res, lecture);

    let afficheUrl = null;
    if (lecture.images.affiche) {
      // Échec Storage ou signature : rien n'est publié (une affiche ne peut
      // pas être ajoutée après coup). L'app garde le formulaire pour réessayer.
      try {
        afficheUrl = await enregistrerPhotoPrivee(lecture.images.affiche, "affiches", firebaseUID, "addEvenement");
      } catch (photoError) {
        return res.status(500).json({ success: false, code: "AFFICHE_NON_ENREGISTREE", error: "L'affiche n'a pas pu être enregistrée. Réessayez." });
      }
    } else if (photoUrl) {
      // L'adresse n'est pas journalisée : seulement son schéma (file, https…)
      const debut = String(photoUrl).split(":")[0].toLowerCase();
      const schema = ["file", "content", "ph", "assets-library", "http", "https", "data"].includes(debut) ? debut : "autre";
      logger.warn("⚠️ addEvenement : adresse d'affiche ignorée (ancienne version de l'app)", { event: "AFFICHE_URL_IGNOREE", schema });
    }

    const fields = {
      "Nom événement": titre,
      "Adresse": adresse || "",
      "Contact": contact || "",
      "Statut": "A venir",
    };

    if (dateHeure) {
      const d = new Date(dateHeure);
      if (!isNaN(d.getTime())) {
        fields["Date et heure"] = d.toISOString();
      }
    }

    if (clubId) fields["Club organisateur"] = [clubId];
    if (prix && !isNaN(parseFloat(prix))) fields["Prix d'entrée"] = parseFloat(prix);
    if (afficheUrl) fields["Photo du gala"] = [{ url: afficheUrl, filename: `affiche.${lecture.images.affiche.ext}` }];

    const record = await base("Événements").create(fields);
    return res.status(200).json({ success: true, id: record.id });

  } catch (error) {
    console.error("❌ Erreur addEvenement:", error);
    return res.status(500).json({ error: "Erreur interne du serveur" });
  }
});

exports.rappelsEvenements = onSchedule({
  schedule: "every day 08:00",
  timeZone: "Europe/Paris",
  region: "europe-west9",
  secrets: ["AIRTABLE_SECRET_KEY", "AIRTABLE_BASE_ID_SECURE"],
}, async (event) => {
  const apiKey = process.env.AIRTABLE_SECRET_KEY;
  const baseId = process.env.AIRTABLE_BASE_ID_SECURE;
  const base = new Airtable({ apiKey, requestTimeout: 10000 }).base(baseId);
  const now = new Date();
  const demain = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  const demainStr = demain.toISOString().split('T')[0];

  const demandes = await base("Demandedematch").select({
    filterByFormula: `AND({Statut} = "Accepté", IS_SAME({Date souhaitée}, "${demainStr}", 'day'))`,
  }).all();

  for (const record of demandes) {
    const f = record.fields || {};
    const nomBoxeur = `${f["Prénom de mon boxeur"] || ""} ${f["Nom de mon boxeur"] || ""}`.trim();
    const nomAdversaire = `${f["Prénom du boxeur adversaire"] || ""} ${f["Nom du boxeur adversaire"] || ""}`.trim();

    // Chaque coach par son UID (lien vers sa fiche, A7), sinon par l'e-mail
    for (const cote of [coachsDemandes.DEMANDE.demandeur, coachsDemandes.DEMANDE.destinataire]) {
      const cible = coachsDemandes.cibleDuCote(f, cote);
      if (!cible.uid && !cible.email) continue;
      const token = await getCoachPushToken(cible);
      await sendPushNotification(
        token,
        '⏰ Combat demain !',
        `${nomBoxeur} vs ${nomAdversaire} — n'oubliez pas votre combat`,
        { type: 'rappel_combat' }
      );
    }
  }

  console.log(`✅ Rappels envoyés pour ${demandes.length} combat(s).`);
});
// ===== CLOUD FUNCTION v2: getEvenements =====
exports.getEvenements = onRequest({
  region: "europe-west9",
  secrets: ["AIRTABLE_SECRET_KEY", "AIRTABLE_BASE_ID_SECURE"]
}, async (req, res) => {

  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") return res.status(204).send("");

  const authorizationHeader = req.headers.authorization;
  if (!authorizationHeader || !authorizationHeader.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Non autorisé" });
  }

  try {
    // Identité : jeton + fiche Coach Airtable (authentifierCoach), plus coaches/{uid}.
    const auth = await authentifierCoach(req, res, creerBaseAirtable());
    if (!auth) return;
    const uid = auth.uid;
    const coachEmail = auth.email;

    const base = new Airtable({ apiKey: process.env.AIRTABLE_SECRET_KEY, requestTimeout: 10000 })
      .base(process.env.AIRTABLE_BASE_ID_SECURE);

    // ── Événements officiels ──
    const records = await base("Événements").select({
      sort: [{ field: "Date et heure", direction: "asc" }],
      filterByFormula: `OR({Statut} = "A venir", {Statut} = "En cours")`,
    }).all();

    const evenements = records.map(record => {
      const f = record.fields || {};
      return {
        id: record.id,
        titre: f["Nom événement"] || "",
        dateFormatee: f["Date formatée"] || "",
        dateRaw: f["Date et heure"] || "",
        adresse: f["Adresse"] || "",
        club: f["Nom club organisateur"] ||
              (Array.isArray(f["Nom du club (from Club organisateur)"]) ? f["Nom du club (from Club organisateur)"][0] : "") || "",
        statut: f["Statut"] || "",
        contact: f["Contact"] || "",
        prix: f["Prix d'entrée"] ? `${f["Prix d'entrée"]} €` : "",
        photo: f["Photo du gala"] ? f["Photo du gala"][0]?.url : null,
      };
    });

    // ── Demandes acceptées (Gala + Sparring) du coach ──
    // Préfiltre UID ou e-mail (n° 20, A7) ; le contrôle exact reste ci-dessous.
    const moi = coachsDemandes.coachConnecte(auth);
    const { demandeur, destinataire } = coachsDemandes.DEMANDE;
    const demandesAccepteesRecords = await base("Demandedematch").select({
      filterByFormula: `AND({Statut} = "Accepté", ${coachsDemandes.formuleCoach(moi, [demandeur, destinataire])})`,
      fields: ["Affichage combat", "Date souhaitée", "Type combat", "Email Coach 1", "Email coach 2", ...coachsDemandes.CHAMPS_DEMANDE],
    }).all();

const combats = demandesAccepteesRecords
      .filter((record) => {
        const f = record.fields || {};
        return coachsDemandes.estAuCoach(f, demandeur, moi) || coachsDemandes.estAuCoach(f, destinataire, moi);
      })
      .map(record => {
        const f = record.fields || {};
        return {
          id: record.id,
          titre: f["Affichage combat"] || "",
          dateRaw: f["Date souhaitée"] || "",
          dateFormatee: f["Date souhaitée"] ? new Date(f["Date souhaitée"]).toLocaleDateString('fr-FR') : "",
          typeCombat: (f["Type combat"] || "").toLowerCase() === "sparring" ? "sparring" : "gala",
          emailCoach1: f["Email Coach 1"] || "",
          emailCoach2: f["Email coach 2"] || "",
        };
      })
      .filter(c => c.dateRaw);

    console.log(`📅 ${combats.length} combats trouvés (coach ${uidCourt(uid)}…)`);

    return res.status(200).json({ success: true, evenements, combats });

  } catch (error) {
    console.error("❌ Erreur getEvenements:", error.response ? JSON.stringify(error.response.data) : error.message);
    return res.status(500).json({ error: "Erreur interne du serveur" });
  }
});

// ===== CLOUD FUNCTION v2: getEvenementsPublics =====
// Publique, sans authentification : alimente la section événements du site vitrine.
// Ne renvoie que des champs publiables, lus par ID de champ : le champ Contact
// (téléphone du club, fldDlgoo2vzkv0HBP) n'est jamais demandé à Airtable.
const EVT_PUBLICS = {
  table: "tblt1IrGv4vBYYBcu",
  nom: "fldZxR62xICqYPWAb",
  date: "fldjGR9qUNZV8WABI",
  adresse: "fldcqNnXd4E1UVWm2",
  club: "fldw3rvnGMCGlMHmt",   // lookup : tableau de noms
  prix: "fldGAGdJ9N8hz5Cyo",
  affiche: "fldVpAel9dMF8jKqa", // pièces jointes
};
const EVT_PUBLICS_ORIGINES = ["https://hitting.fr", "https://www.hitting.fr"];
const EVT_PUBLICS_TTL_MS = 5 * 60 * 1000;
// Cache par instance : chaque instance Cloud Run garde le sien.
let evtPublicsCache = { data: null, expireA: 0 };
let evtPublicsEnCours = null; // évite plusieurs appels Airtable simultanés

// Décalage (ms) entre l'heure de Paris et UTC à l'instant donné (+1 h l'hiver, +2 h l'été).
function decalageParisMs(instant) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: "Europe/Paris", hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(instant).map((x) => [x.type, x.value]));
  const commeUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return commeUtc - Math.floor(instant.getTime() / 1000) * 1000;
}

// Minuit (heure de Paris) du jour courant à Paris, en Date UTC.
// Les changements d'heure ont lieu entre 2 h et 3 h : le décalage à minuit est fiable.
function debutJourneeParis(maintenant = new Date()) {
  const [a, m, j] = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Paris" })
    .format(maintenant).split("-").map(Number);
  const minuitUtc = Date.UTC(a, m - 1, j);
  return new Date(minuitUtc - decalageParisMs(new Date(minuitUtc)));
}

async function chargerEvenementsPublics() {
  const debutJournee = debutJourneeParis().toISOString();
  const records = await creerBaseAirtable()(EVT_PUBLICS.table).select({
    returnFieldsByFieldId: true,
    fields: [EVT_PUBLICS.nom, EVT_PUBLICS.date, EVT_PUBLICS.adresse, EVT_PUBLICS.club, EVT_PUBLICS.prix, EVT_PUBLICS.affiche],
    // Statuts publiés : « A venir » et « En cours ». « Términé » et « Annulé » sont exclus,
    // de même que tout statut ajouté plus tard (liste blanche).
    // Date : depuis minuit (Paris) du jour courant, pour qu'un gala du soir reste
    // visible toute la journée et disparaisse le lendemain. Sans date : exclu.
    filterByFormula: `AND(OR({Statut} = "A venir", {Statut} = "En cours"), {Date et heure}, NOT(IS_BEFORE({Date et heure}, DATETIME_PARSE("${debutJournee}"))))`,
    sort: [{ field: EVT_PUBLICS.date, direction: "asc" }],
    maxRecords: 10,
  }).all();

  return records.map((record) => {
    const f = record.fields || {};
    const club = f[EVT_PUBLICS.club];
    const affiche = Array.isArray(f[EVT_PUBLICS.affiche]) ? f[EVT_PUBLICS.affiche][0] : null;
    return {
      id: record.id,
      nom: f[EVT_PUBLICS.nom] || "",
      date: f[EVT_PUBLICS.date] || null, // ISO 8601 UTC
      adresse: f[EVT_PUBLICS.adresse] || "",
      club: (Array.isArray(club) ? club[0] : club) || "",
      prix: typeof f[EVT_PUBLICS.prix] === "number" ? f[EVT_PUBLICS.prix] : null, // en euros
      affiche: affiche ? affiche.url : null,
    };
  });
}

exports.getEvenementsPublics = onRequest({
  region: "europe-west9",
  secrets: ["AIRTABLE_SECRET_KEY", "AIRTABLE_BASE_ID_SECURE"]
}, async (req, res) => {
  const origine = req.headers.origin;
  if (EVT_PUBLICS_ORIGINES.includes(origine)) res.set("Access-Control-Allow-Origin", origine);
  res.set("Vary", "Origin");
  res.set("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.status(204).send("");
  if (req.method !== "GET") return res.status(405).json({ error: "Méthode non autorisée" });

  try {
    if (!evtPublicsCache.data || Date.now() >= evtPublicsCache.expireA) {
      if (!evtPublicsEnCours) {
        evtPublicsEnCours = chargerEvenementsPublics()
          .then((data) => { evtPublicsCache = { data, expireA: Date.now() + EVT_PUBLICS_TTL_MS }; })
          .finally(() => { evtPublicsEnCours = null; });
      }
      await evtPublicsEnCours;
    }
    res.set("Cache-Control", "public, max-age=300, s-maxage=300");
    return res.status(200).json({ evenements: evtPublicsCache.data });
  } catch (error) {
    console.error("❌ Erreur getEvenementsPublics :", error.response ? JSON.stringify(error.response.data) : error.message);
    // Airtable indisponible : on sert la dernière liste connue plutôt qu'une erreur
    if (evtPublicsCache.data) {
      res.set("Cache-Control", "public, max-age=60");
      return res.status(200).json({ evenements: evtPublicsCache.data });
    }
    res.set("Cache-Control", "no-store");
    return res.status(500).json({ error: "Erreur lors de la récupération des événements" });
  }
});

exports.getMatchsPossibles = onRequest({
  region: "europe-west9",
  secrets: ["AIRTABLE_SECRET_KEY", "AIRTABLE_BASE_ID_SECURE"]
}, async (req, res) => {

  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") return res.status(204).send("");

  const authorizationHeader = req.headers.authorization;
  if (!authorizationHeader || !authorizationHeader.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Non autorisé" });
  }

  try {
    // Identité : jeton + fiche Coach Airtable (authentifierCoach), plus coaches/{uid}.
    const auth = await authentifierCoach(req, res, creerBaseAirtable());
    if (!auth) return;
    const uid = auth.uid;
    const coachEmail = auth.email;

    const boxeurId = req.query.boxeurId;
   const dateSouhaitee = req.query.dateSouhaitee || null;
if (!boxeurId) return res.status(400).json({ error: "boxeurId manquant" });

    console.log('🔍 Recherche matchs pour boxeurId:', boxeurId, '| coach:', `${uidCourt(uid)}…`, '| date:', dateSouhaitee);

    const base = new Airtable({ apiKey: process.env.AIRTABLE_SECRET_KEY, requestTimeout: 10000 })
      .base(process.env.AIRTABLE_BASE_ID_SECURE);

    // ── Fonction de normalisation des noms ──
    const normalizeNom = (str) => str.toLowerCase().trim().split(/\s+/).sort().join(' ');



// Après — filtre par date uniquement si dateSouhaitee est fournie
// ── Récupère les demandes actives (En attente + Accepté) ──
// Seulement les demandes du coach (n° 20) : une paire déjà demandée contient
// son boxeur, donc la demande vient de lui (demandeur) ou lui est adressée
// (destinataire), par son UID ou, pour une demande pas encore rattachée, son e-mail (A7).
const moiDemandes = coachsDemandes.coachConnecte(auth);
const demandesRecords = await base("Demandedematch").select({
  filterByFormula: `AND(OR({Statut} = "En attente", {Statut} = "Accepté"), ${coachsDemandes.formuleCoach(moiDemandes, [coachsDemandes.DEMANDE.demandeur, coachsDemandes.DEMANDE.destinataire])})`,
  fields: ["Date souhaitée", "Prénom de mon boxeur", "Nom de mon boxeur", "Prénom du boxeur adversaire", "Nom du boxeur adversaire",
    "Email Coach 1", "Email coach 2", ...coachsDemandes.CHAMPS_DEMANDE],
}).all();

const pairesDejaDemandeesSet = new Set();
for (const dem of demandesRecords) {
  const fd = dem.fields || {};
  // Contrôle exact derrière le préfiltre
  if (!coachsDemandes.estAuCoach(fd, coachsDemandes.DEMANDE.demandeur, moiDemandes)
    && !coachsDemandes.estAuCoach(fd, coachsDemandes.DEMANDE.destinataire, moiDemandes)) continue;
  const dateDemande = fd["Date souhaitée"] || "";

  // ✅ Si pas de date fournie, on ignore le filtre de date
  if (dateSouhaitee && (!dateDemande || !dateDemande.startsWith(dateSouhaitee))) continue;

  const nomCompletBoxeur = normalizeNom(
    `${fd["Prénom de mon boxeur"] || ""} ${fd["Nom de mon boxeur"] || ""}`
  );
  const nomCompletAdversaire = normalizeNom(
    `${fd["Prénom du boxeur adversaire"] || ""} ${fd["Nom du boxeur adversaire"] || ""}`
  );
  const paire = [nomCompletBoxeur, nomCompletAdversaire].sort().join('|');
  pairesDejaDemandeesSet.add(paire);
}

    // ── Matchs possibles du coach (préfiltre e-mail, n° 20 ; contrôle exact ci-dessous) ──
    const allRecords = await base("Matchs possibles").select({
      filterByFormula: formuleContientEmail(coachEmail, "Email coach 1", "Email coach 2"),
      fields: [
        "Email coach 1",
        "Email coach 2",
        "Boxeur 1",
        "Boxeur 2",
        "Nom et prénom boxeur 1",
        "Nom et prénom boxeur 2 ",
        "Photo du  boxeur",
        "Photo boxeur 2 ",
        "Palmares (from Boxeurs)",
        "Palmares (from Palmares boxeur 2)",
        "club Boxeur demandeur",
        "club Boxeur 1",
        "Affichage combat",
        "Catégorie de poids",
        "Nom club Boxeur 1",
        "Nom club Boxeur 2",
        "Sexe"
      ]
    }).all();
    console.log('📦 Total records:', allRecords.length);

    const matchs = [];
    const seenAdversaireIds = new Set();

    for (const record of allRecords) {
      const f = record.fields || {};

      const emailCoach1 = Array.isArray(f["Email coach 1"]) ? f["Email coach 1"][0] : f["Email coach 1"] || "";
      const emailCoach2 = Array.isArray(f["Email coach 2"]) ? f["Email coach 2"][0] : f["Email coach 2"] || "";
      const boxeur1Ids = Array.isArray(f["Boxeur 1"]) ? f["Boxeur 1"].map(b => b.id || b) : [];
      const boxeur2Ids = Array.isArray(f["Boxeur 2"]) ? f["Boxeur 2"].map(b => b.id || b) : [];

      const isCoach1Match = emailCoach1.toLowerCase() === coachEmail.toLowerCase() && boxeur1Ids.includes(boxeurId);
      const isCoach2Match = emailCoach2.toLowerCase() === coachEmail.toLowerCase() && boxeur2Ids.includes(boxeurId);

      if (!isCoach1Match && !isCoach2Match) continue;

      const isCoach1 = isCoach1Match;

      const adversaireNom = isCoach1
        ? (f["Nom et prénom boxeur 2 "] || "")
        : (f["Nom et prénom boxeur 1"] || "");

      const monNom = isCoach1
        ? (f["Nom et prénom boxeur 1"] || "")
        : (f["Nom et prénom boxeur 2 "] || "");

      const adversaireId = isCoach1
        ? (boxeur2Ids[0] || null)
        : (boxeur1Ids[0] || null);

      if (!adversaireNom || adversaireNom.trim() === '') continue;

      const pairKey = [boxeurId, adversaireId].sort().join('-');
      if (!adversaireId || seenAdversaireIds.has(pairKey)) continue;
      seenAdversaireIds.add(pairKey);

      // ── Filtre : paire déjà demandée à cette date ? ──
      const monNomNormalized = normalizeNom(monNom);
      const adversaireNomNormalized = normalizeNom(adversaireNom);
      const paireCle = [monNomNormalized, adversaireNomNormalized].sort().join('|');

      if (pairesDejaDemandeesSet.has(paireCle)) {
        console.log('🚫 Paire filtrée (déjà demandée):', paireCle);
        continue;
      }

      let adversaireClub = "";
      adversaireClub = isCoach1
        ? (Array.isArray(f["Nom club Boxeur 2"]) ? f["Nom club Boxeur 2"][0] : f["Nom club Boxeur 2"] || "")
        : (Array.isArray(f["Nom club Boxeur 1"]) ? f["Nom club Boxeur 1"][0] : f["Nom club Boxeur 1"] || "");

      const adversairePhoto = isCoach1
        ? (f["Photo boxeur 2 "] ? f["Photo boxeur 2 "][0]?.url : null)
        : (f["Photo du  boxeur"] ? f["Photo du  boxeur"][0]?.url : null);

      const palmaresStr = isCoach1
        ? (Array.isArray(f["Palmares (from Palmares boxeur 2)"]) ? f["Palmares (from Palmares boxeur 2)"][0] : f["Palmares (from Palmares boxeur 2)"] || "")
        : (Array.isArray(f["Palmares (from Boxeurs)"]) ? f["Palmares (from Boxeurs)"][0] : f["Palmares (from Boxeurs)"] || "");

      let palmares = { vic: '—', def: '—', nuls: '—', ko: '—' };
      if (palmaresStr) {
        const m = palmaresStr.match(/(\d+)V-(\d+)D-(\d+)N\s*\((\d+)KO\)/i);
        if (m) palmares = { vic: m[1], def: m[2], nuls: m[3], ko: m[4] };
      }

      console.log('✅ Match:', adversaireNom, '| club:', adversaireClub);

      matchs.push({
        id: record.id,
        affichageCombat: f["Affichage combat"] || "",
        // ID de la fiche Boxeurs de l'adversaire : renvoyé par addDemandeMatch
        // pour lier la demande (et donc le futur résultat) au bon boxeur.
        adversaireId,
        adversaireNom,
        adversaireClub,
        adversairePhoto,
        sexe: f["Sexe"] || "",
        categoriePoids: f["Catégorie de poids"] || "",
        emailCoach2: isCoach1 ? emailCoach2 : emailCoach1,
        palmares,
      });
    }

    console.log('🎯 Matchs uniques trouvés:', matchs.length);
    return res.status(200).json({ success: true, matchs });

  } catch (error) {
    console.error("❌ Erreur getMatchsPossibles:", error.response ? JSON.stringify(error.response.data) : error.message);
    return res.status(500).json({ error: "Erreur interne du serveur" });
  }
});

// ===== CLOUD FUNCTION v2: addDemandeMatch =====
exports.addDemandeMatch = onRequest({
  region: "europe-west9",
  secrets: ["AIRTABLE_SECRET_KEY", "AIRTABLE_BASE_ID_SECURE"]
}, async (req, res) => {

  res.set("Access-Control-Allow-Origin", "*");
  if (req.method === "OPTIONS") {
    res.set("Access-Control-Allow-Methods", "POST");
    res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
    return res.status(204).send("");
  }

  try {
    const base = creerBaseAirtable();
    const auth = await authentifierCoach(req, res, base);
    if (!auth) return;

    // emailCoach1 et emailCoach2 éventuellement envoyés par l'app sont ignorés.
    const {
      nomBoxeur, prenomBoxeur,
      nomAdversaire, prenomAdversaire,
      dateSouhaitee,
      adresse, message,
      clubBoxeur, clubAdversaire,
      categorieDemandeur, categorieAdversaire,
      typeCombat,
      boxeurId: boxeurIdRecu, adversaireId: adversaireIdRecu,
    } = req.body || {};

    // Demandeur = e-mail du jeton
    const emailCoach1 = auth.email;
    const emailFormule = echapperFormule(auth.email);

    // Comparaison de noms insensible à la casse et à l'ordre des mots : les
    // versions de l'app antérieures au 14/11/2026 n'envoient ni boxeurId ni
    // adversaireId, et découpent « Prénom Nom » au premier espace (un prénom
    // composé se retrouve donc à cheval sur prénom et nom).
    const normaliserNom = (str) => String(str || "").toLowerCase().trim().split(/\s+/).filter(Boolean).sort().join(" ");

    // ── 1. Mon boxeur : par son ID s'il est fourni, sinon par son nom parmi
    //       les boxeurs liés au coach connecté (lien Boxeurs.Coach).
    let idsMesBoxeurs;
    if (estIdAirtable(boxeurIdRecu)) {
      let monBoxeur;
      try {
        monBoxeur = await base("Boxeurs").find(boxeurIdRecu);
      } catch (findError) {
        if (findError.statusCode === 404) return res.status(404).json({ error: "Boxeur introuvable" });
        throw findError;
      }
      const coachsDuBoxeur = Array.isArray((monBoxeur.fields || {})["Coach"]) ? monBoxeur.fields["Coach"] : [];
      if (!coachsDuBoxeur.includes(auth.coach.id)) {
        return res.status(403).json({ error: "Ce boxeur n'appartient pas à ce coach" });
      }
      idsMesBoxeurs = [boxeurIdRecu];
    } else {
      const nomRecherche = normaliserNom(`${prenomBoxeur || ""} ${nomBoxeur || ""}`);
      if (!nomRecherche) return res.status(400).json({ error: "Boxeur manquant" });
      // Préfiltre par e-mail (ARRAYJOIN d'un lien renvoie les e-mails des coachs),
      // puis contrôle exact sur l'ID de la fiche Coach.
      const boxeursDuCoach = await base("Boxeurs").select({
        filterByFormula: `FIND("${emailFormule}", LOWER(ARRAYJOIN({Coach})))`,
        fields: ["Coach", "Prénom", "Nom du boxeur"],
      }).all();
      idsMesBoxeurs = boxeursDuCoach
        .filter((r) => ((r.fields || {})["Coach"] || []).includes(auth.coach.id))
        .filter((r) => normaliserNom(`${r.fields["Prénom"] || ""} ${r.fields["Nom du boxeur"] || ""}`) === nomRecherche)
        .map((r) => r.id);
      if (idsMesBoxeurs.length === 0) {
        return res.status(404).json({ error: "Aucun de vos boxeurs ne porte ce nom" });
      }
    }

    // ── 2. Adversaire et e-mail du coach adverse : retrouvés dans Matchs
    //       possibles, avec la même règle que getMatchsPossibles (mon e-mail et
    //       mon boxeur d'un côté, l'adversaire de l'autre). L'adversaire est
    //       identifié par son ID s'il est fourni, sinon par son nom. Le filtre
    //       Airtable ne fait que réduire la liste ; le contrôle exact est ici.
    const adversaireParId = estIdAirtable(adversaireIdRecu);
    const nomAdversaireRecherche = normaliserNom(`${prenomAdversaire || ""} ${nomAdversaire || ""}`);
    if (!adversaireParId && !nomAdversaireRecherche) return res.status(400).json({ error: "Adversaire manquant" });

    const candidats = await base("Matchs possibles").select({
      filterByFormula: `OR(FIND("${emailFormule}", LOWER(ARRAYJOIN({Email coach 1}))), FIND("${emailFormule}", LOWER(ARRAYJOIN({Email coach 2}))))`,
      fields: ["Email coach 1", "Email coach 2", "Boxeur 1", "Boxeur 2", "Nom et prénom boxeur 1", "Nom et prénom boxeur 2 "],
    }).all();

    // Combinaisons distinctes (mon boxeur, adversaire, coach adverse) trouvées
    const correspondances = new Map();
    for (const record of candidats) {
      const f = record.fields || {};
      const cotes = [
        { email: emailDeChamp(f["Email coach 1"]), ids: f["Boxeur 1"] || [], autreEmail: emailDeChamp(f["Email coach 2"]), autreIds: f["Boxeur 2"] || [], autreNom: f["Nom et prénom boxeur 2 "] },
        { email: emailDeChamp(f["Email coach 2"]), ids: f["Boxeur 2"] || [], autreEmail: emailDeChamp(f["Email coach 1"]), autreIds: f["Boxeur 1"] || [], autreNom: f["Nom et prénom boxeur 1"] },
      ];
      for (const c of cotes) {
        if (c.email !== auth.email) continue;
        const monId = idsMesBoxeurs.find((id) => c.ids.includes(id));
        const idAdverse = c.autreIds[0] || null;
        if (!monId || !idAdverse || !c.autreEmail) continue;
        const adversaireOk = adversaireParId
          ? idAdverse === adversaireIdRecu
          : normaliserNom(c.autreNom) === nomAdversaireRecherche;
        if (adversaireOk) correspondances.set(`${monId}|${idAdverse}|${c.autreEmail}`, { monId, idAdverse, emailAdverse: c.autreEmail });
      }
    }

    if (correspondances.size === 0) {
      return res.status(403).json({ error: "Ce combat ne fait pas partie de vos matchs possibles" });
    }
    if (correspondances.size > 1) {
      // Homonymes (deux de mes boxeurs, ou deux adversaires, de même nom) :
      // on ne choisit pas au hasard à qui rattacher le combat.
      logger.error(`❌ addDemandeMatch: ${correspondances.size} combats possibles pour ces noms (coach ${uidCourt(auth.uid)}…)`, {
        event: "DEMANDE_MATCH_AMBIGUE", uid: uidCourt(auth.uid), correspondances: [...correspondances.keys()],
      });
      return res.status(409).json({
        error: "Plusieurs boxeurs portent ce nom. Mettez l'application à jour pour envoyer cette demande.",
        code: "BOXEUR_AMBIGU",
      });
    }
    const { monId: boxeurId, idAdverse: adversaireId, emailAdverse: emailCoach2 } = [...correspondances.values()][0];

    // ── 3. Fiches Coach des deux côtés (A7, n° 11) : le demandeur est la fiche
    //       du jeton ; le destinataire, la seule fiche Coach qui porte l'e-mail
    //       adverse. Sans fiche unique (ou si la lecture échoue), le lien reste
    //       vide : la demande est créée quand même et l'e-mail sert de secours
    //       (le script de migration pourra la rattacher plus tard).
    let ficheDestinataire = null;
    if (emailCoach2 === auth.email) {
      ficheDestinataire = { id: auth.coach.id, uid: auth.uid };
    } else {
      try {
        const fiches = await base("Coach").select({
          filterByFormula: `LOWER(TRIM({Email})) = "${echapperFormule(emailCoach2)}"`,
          fields: ["Email", "Firebase UID"],
          maxRecords: 2,
        }).all();
        if (fiches.length === 1) {
          ficheDestinataire = { id: fiches[0].id, uid: String((fiches[0].fields || {})["Firebase UID"] || "") };
        } else {
          logger.warn("⚠️ addDemandeMatch : coach destinataire non rattaché", {
            event: "DEMANDE_DESTINATAIRE_NON_RATTACHE", raison: fiches.length ? "FICHES_MULTIPLES" : "AUCUNE_FICHE",
          });
        }
      } catch (err) {
        logger.warn("⚠️ addDemandeMatch : coach destinataire non rattaché", {
          event: "DEMANDE_DESTINATAIRE_NON_RATTACHE", raison: "LECTURE", code: err.statusCode || err.code || null,
        });
      }
    }

    const apiKey = process.env.AIRTABLE_SECRET_KEY;
    const baseId = process.env.AIRTABLE_BASE_ID_SECURE;

    const fields = {
      "Nom de mon boxeur": nomBoxeur || "",
      "Prénom de mon boxeur": prenomBoxeur || "",
      "Nom du boxeur adversaire": nomAdversaire || "",
      "Prénom du boxeur adversaire": prenomAdversaire || "",
      "Message": message || "",
      "Adresse du combat": adresse || "",
      "Email Coach 1": emailCoach1 || "",
      "Club du boxeur": clubBoxeur || "",
      "Club boxeur adversaire": clubAdversaire || "",
      "Catégorie de poids demandeur": Array.isArray(categorieDemandeur) ? categorieDemandeur[0] : categorieDemandeur || "",
      "Catégorie de poids adversaire": Array.isArray(categorieAdversaire) ? categorieAdversaire[0] : categorieAdversaire || "",
      "Type combat": typeCombat || "Gala",
      "Statut": "En attente",
      "Date demande": new Date().toISOString().split('T')[0],
    };

    // ✅ La date arrive déjà en YYYY-MM-DD depuis le front — on l'utilise directement sans reconversion UTC
    if (dateSouhaitee) {
      fields["Date souhaitée"] = dateSouhaitee;
    }

    fields["Email coach 2"] = emailCoach2;

    // Liens vers les fiches Boxeurs des deux combattants : c'est par eux que
    // getBoxeurs rattache chaque combat de Résultats au bon boxeur.
    fields["Mon boxeur"] = [boxeurId];
    fields["Boxeur adversaire"] = [adversaireId];

    // Liens vers les fiches Coach (A7) : c'est par eux que les demandes et les
    // résultats sont retrouvés, même après un changement d'e-mail.
    fields["Coach demandeur"] = [auth.coach.id];
    if (ficheDestinataire) fields["Coach destinataire"] = [ficheDestinataire.id];

    const response = await axios.post(
      `https://api.airtable.com/v0/${baseId}/Demandedematch`,
      { fields },
      { headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" }, timeout: 10000 }
    );

    // 🔔 Notification push au coach adverse
    const token = await getCoachPushToken({ uid: ficheDestinataire ? ficheDestinataire.uid : "", email: emailCoach2 });
    await sendPushNotification(
      token,
      '🥊 Nouvelle demande de combat',
      `${prenomBoxeur} ${nomBoxeur} vs ${prenomAdversaire} ${nomAdversaire}`,
      { type: 'demande_recue', demandeId: response.data.id }
    );

    return res.status(200).json({ success: true, id: response.data.id });

  } catch (error) {
    console.error("❌ Erreur addDemandeMatch:",
      error.response ? JSON.stringify(error.response.data) : error.message
    );
    return res.status(500).json({ error: "Erreur interne du serveur" });
  }
});

// ===== CLOUD FUNCTION v2: getDemandesMatch =====
exports.getDemandesMatch = onRequest({
  region: "europe-west9",
  secrets: ["AIRTABLE_SECRET_KEY", "AIRTABLE_BASE_ID_SECURE"]
}, async (req, res) => {

  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") return res.status(204).send("");

  const authorizationHeader = req.headers.authorization;
  if (!authorizationHeader || !authorizationHeader.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Non autorisé" });
  }

  try {
    // Identité : jeton + fiche Coach Airtable (authentifierCoach), plus coaches/{uid}.
    const auth = await authentifierCoach(req, res, creerBaseAirtable());
    if (!auth) return;
    const uid = auth.uid;
    const coachEmail = auth.email;

    const base = new Airtable({ apiKey: process.env.AIRTABLE_SECRET_KEY, requestTimeout: 10000 })
      .base(process.env.AIRTABLE_BASE_ID_SECURE);

    // Préfiltre UID ou e-mail (n° 20, A7) ; le tri envoyées / reçues reste exact ci-dessous.
    const moi = coachsDemandes.coachConnecte(auth);
    const { demandeur, destinataire } = coachsDemandes.DEMANDE;
    const allRecords = await base("Demandedematch").select({
      filterByFormula: coachsDemandes.formuleCoach(moi, [demandeur, destinataire]),
      fields: [
        "ID Demande", "Nom de mon boxeur", "Prénom de mon boxeur",
        "Nom du boxeur adversaire", "Prénom du boxeur adversaire",
        "Date souhaitée", "Date demande", "Adresse du combat", "Message", "Statut",
        "Type combat", "Club du boxeur", "Club boxeur adversaire",
        "Catégorie de poids demandeur", "Catégorie de poids adversaire",
        "Commentaire du refus", "Email Coach 1", "Email coach 2",
        ...coachsDemandes.CHAMPS_DEMANDE,
      ],
    }).all();

    const envoyees = [];
    const recues = [];

    for (const record of allRecords) {
      const f = record.fields || {};

      const demande = {
        id: record.id,
        idDemande: f["ID Demande"] || "",
        nomBoxeur: f["Nom de mon boxeur"] || "",
        prenomBoxeur: f["Prénom de mon boxeur"] || "",
        nomAdversaire: f["Nom du boxeur adversaire"] || "",
        prenomAdversaire: f["Prénom du boxeur adversaire"] || "",
        dateSouhaitee: f["Date souhaitée"] || "",
        dateDemande: f["Date demande"] || "",
        adresse: f["Adresse du combat"] || "",
        message: f["Message "] || f["Message"] || "",
        statut: f["Statut"] || "En attente",
        typeCombat: Array.isArray(f["Type combat"]) ? f["Type combat"][0] : f["Type combat"] || "",
        clubBoxeur: f["Club du boxeur"] || "",
        clubAdversaire: f["Club boxeur adversaire"] || "",
        categorieDemandeur: f["Catégorie de poids demandeur"] || "",
        categorieAdversaire: f["Catégorie de poids adversaire"] || "",
        commentaireRefus: f["Commentaire du refus"] || "",
      };

      // Lien vers la fiche Coach s'il est rempli, sinon e-mail (A7)
      if (coachsDemandes.estAuCoach(f, demandeur, moi)) {
        envoyees.push(demande);
      } else if (coachsDemandes.estAuCoach(f, destinataire, moi)) {
        recues.push(demande);
      }
    }

    return res.status(200).json({ success: true, envoyees, recues });

  } catch (error) {
    console.error("❌ Erreur getDemandesMatch:", error.response ? JSON.stringify(error.response.data) : error.message);
    return res.status(500).json({ error: "Erreur interne du serveur" });
  }
});
// ===== CLOUD FUNCTION v2: updateDemandeMatch =====
exports.updateDemandeMatch = onRequest({
  region: "europe-west9",
  secrets: ["AIRTABLE_SECRET_KEY", "AIRTABLE_BASE_ID_SECURE"]
}, async (req, res) => {

  res.set("Access-Control-Allow-Origin", "*");
  if (req.method === "OPTIONS") {
    res.set("Access-Control-Allow-Methods", "POST");
    res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
    return res.status(204).send("");
  }

  try {
    const base = creerBaseAirtable();
    const auth = await authentifierCoach(req, res, base);
    if (!auth) return;

    const { demandeId, statut, commentaireRefus } = req.body || {};

    if (!estIdAirtable(demandeId)) return res.status(400).json({ error: "demandeId manquant ou invalide" });
    if (!statut || !["Accepté", "Refusé"].includes(statut)) {
      return res.status(400).json({ error: "statut invalide (Accepté ou Refusé attendu)" });
    }

    // Seul le coach destinataire peut accepter ou refuser : lien « Coach
    // destinataire » s'il est rempli, sinon « Email coach 2 » (A7).
    let demande;
    try {
      demande = await base("Demandedematch").find(demandeId);
    } catch (findError) {
      if (findError.statusCode === 404) return res.status(404).json({ error: "Demande introuvable" });
      throw findError;
    }
    const fDemande = demande.fields || {};
    if (!coachsDemandes.estAuCoach(fDemande, coachsDemandes.DEMANDE.destinataire, coachsDemandes.coachConnecte(auth))) {
      return res.status(403).json({ error: "Seul le coach destinataire peut répondre à cette demande" });
    }

    const apiKey = process.env.AIRTABLE_SECRET_KEY;
    const baseId = process.env.AIRTABLE_BASE_ID_SECURE;

    const fields = {
      "Statut": statut,
    };

    if (statut === "Refusé" && commentaireRefus) {
      fields["Commentaire du refus"] = commentaireRefus;
    }

    console.log('📤 Update demande:', demandeId, '| fields:', JSON.stringify(fields));

    await axios.patch(
      `https://api.airtable.com/v0/${baseId}/Demandedematch/${demandeId}`,
      { fields },
      { headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" }, timeout: 10000 }
    );

       // 🔔 Notification push au coach demandeur (fiche déjà lue ci-dessus)
   try {
     const f = fDemande;
     const cibleDemandeur = coachsDemandes.cibleDuCote(f, coachsDemandes.DEMANDE.demandeur);
     const nomBoxeur = `${f["Prénom de mon boxeur"] || ""} ${f["Nom de mon boxeur"] || ""}`.trim();
     const nomAdversaire = `${f["Prénom du boxeur adversaire"] || ""} ${f["Nom du boxeur adversaire"] || ""}`.trim();

     if (cibleDemandeur.uid || cibleDemandeur.email) {
       const token = await getCoachPushToken(cibleDemandeur);
       const title = statut === "Accepté" ? "✅ Demande acceptée" : "❌ Demande refusée";
       const body = statut === "Accepté"
         ? `${nomBoxeur} vs ${nomAdversaire} — combat confirmé !`
         : `${nomBoxeur} vs ${nomAdversaire} a été refusée`;
       await sendPushNotification(token, title, body, { type: 'demande_statut', demandeId });
     }
   } catch (notifError) {
     console.error('❌ Erreur notification statut demande:', notifError.message);
   }

    return res.status(200).json({ success: true });

  } catch (error) {
    console.error("❌ Erreur updateDemandeMatch:", error.response ? JSON.stringify(error.response.data) : error.message);
    return res.status(500).json({ error: "Erreur interne du serveur" });
  }
});

// ===== CLOUD FUNCTION v2: getNotifications =====
exports.getNotifications = onRequest({
  region: "europe-west9",
  secrets: ["AIRTABLE_SECRET_KEY", "AIRTABLE_BASE_ID_SECURE"]
}, async (req, res) => {

  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") return res.status(204).send("");

  const authorizationHeader = req.headers.authorization;
  if (!authorizationHeader || !authorizationHeader.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Non autorisé" });
  }

  try {
    // Identité : jeton + fiche Coach Airtable (authentifierCoach), plus coaches/{uid}.
    const auth = await authentifierCoach(req, res, creerBaseAirtable());
    if (!auth) return;
    const uid = auth.uid;
    // Données de suivi, pas l'identité : dernière consultation des notifications
    const coachDoc = await admin.firestore().doc(`coaches/${uid}`).get();
    const coachData = coachDoc.exists ? (coachDoc.data() || {}) : {};
    const coachEmail = auth.email;
    const airtableCoachId = auth.coach.id;

    // ✅ Timestamp de dernière consultation (peut être null si jamais vu)
    const notificationsLastSeenAt = coachData.notificationsLastSeenAt
      ? coachData.notificationsLastSeenAt.toDate().toISOString()
      : null;

    const base = new Airtable({ apiKey: process.env.AIRTABLE_SECRET_KEY, requestTimeout: 10000 })
      .base(process.env.AIRTABLE_BASE_ID_SECURE);

    // ── Demandes en attente (envoyées + reçues) ──
    // Préfiltre (n° 20) : demandes du coach, statut En attente, Accepté ou vide
    // (un statut vide compte comme « En attente » ci-dessous). Les champs
    // « Date souhaitée (format) » et « Date et heure » lus plus bas n'existent
    // pas dans Demandedematch : ils ne sont pas demandés (Airtable refuserait
    // un nom de champ inconnu) et restent vides, comme avant.
    // Coach reconnu par son UID (lien vers sa fiche) ou, pour une demande pas
    // encore rattachée, par son e-mail (A7).
    const moi = coachsDemandes.coachConnecte(auth);
    const { demandeur, destinataire } = coachsDemandes.DEMANDE;
    const demandesRecords = await base("Demandedematch").select({
      filterByFormula: `AND(OR({Statut} = "En attente", {Statut} = "Accepté", {Statut} = ""), ${coachsDemandes.formuleCoach(moi, [demandeur, destinataire])})`,
      fields: [
        "Email Coach 1", "Email coach 2", "Statut",
        "Nom de mon boxeur", "Prénom de mon boxeur",
        "Nom du boxeur adversaire", "Prénom du boxeur adversaire",
        "Date demande", "Date souhaitée",
        ...coachsDemandes.CHAMPS_DEMANDE,
      ],
    }).all();
const now = new Date();
    const todayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const demandesEnAttente = demandesRecords
      .map((record) => {
        const f = record.fields || {};
        return {
          id: record.id,
          emailCoach1: f["Email Coach 1"] || "",
          emailCoach2: f["Email coach 2"] || "",
          // Rôle du coach, retiré de la réponse plus bas
          _demandeur: coachsDemandes.estAuCoach(f, demandeur, moi),
          _destinataire: coachsDemandes.estAuCoach(f, destinataire, moi),
          statut: f["Statut"] || "En attente",
          nomBoxeur: f["Nom de mon boxeur"] || "",
          prenomBoxeur: f["Prénom de mon boxeur"] || "",
          nomAdversaire: f["Nom du boxeur adversaire"] || "",
          prenomAdversaire: f["Prénom du boxeur adversaire"] || "",
          dateDemande: f["Date demande"] || "",
          dateSouhaitee: f["Date souhaitée (format)"] || f["Date souhaitée"] || "",
          dateRaw: f["Date et heure"] || record._rawJson.createdTime,
        };
      })
      .filter((d) => {
        if (d.statut === "En attente") return true;
        if (d.statut === "Accepté") {
          if (!d.dateSouhaitee) return false;
          const dDate = new Date(d.dateSouhaitee);
          if (isNaN(dDate.getTime())) return false;
          const dDateStart = new Date(Date.UTC(dDate.getUTCFullYear(), dDate.getUTCMonth(), dDate.getUTCDate()));
          return dDateStart >= todayStart;
        }
        return false;
      })
      .filter((d) => d._demandeur || d._destinataire)
      .map(({ _demandeur, _destinataire, ...d }) => ({
        ...d,
        type: _destinataire ? 'recue' : 'envoyee',
      }));

    // ── Boxeurs (validés + en attente + refusés) ──
    let boxeursValides = [];
    let boxeursEnAttente = [];
    let boxeursRefuses = [];

    if (airtableCoachId) {
      // Préfiltre e-mail (ARRAYJOIN d'un lien renvoie les e-mails des coachs, n° 20) ;
      // le contrôle exact sur l'ID de la fiche Coach reste ci-dessous.
      const boxeursRecords = await base("Boxeurs en attente").select({
        filterByFormula: `FIND("${echapperFormule(String(coachEmail).trim().toLowerCase())}", LOWER(ARRAYJOIN({Liaison vers Coach})))`,
        fields: ["Nom", "Prénom", "Statut de validation", "Date changement statut", "Motif du refus", "Liaison vers Coach"],
      }).all();

      for (const record of boxeursRecords) {
        const f = record.fields || {};
        const coachIds = Array.isArray(f["Liaison vers Coach"]) ? f["Liaison vers Coach"] : [];
        if (!coachIds.includes(airtableCoachId)) continue;

        const statutValidation = f["Statut de validation"] || "";
        const dateChangementStatut = f["Date changement statut"] || record._rawJson.createdTime;

        const boxeur = {
          id: record.id,
          nom: f["Nom"] || "",
          prenom: f["Prénom"] || "",
          dateRaw: dateChangementStatut,
        };

        if (statutValidation === "Validé") {
          boxeursValides.push({ ...boxeur, dateValidation: dateChangementStatut });
        } else if (statutValidation === "En attente") {
          boxeursEnAttente.push({ ...boxeur, dateRaw: record._rawJson.createdTime });
        } else if (statutValidation === "Refusé") {
          boxeursRefuses.push({
            ...boxeur,
            motifRefus: f["Motif du refus"] || "Aucun motif précisé",
          });
        }
      }
    }

    return res.status(200).json({
      success: true,
      notificationsLastSeenAt,
      demandesEnAttente,
      boxeursValides,
      boxeursEnAttente,
      boxeursRefuses,
    });

  } catch (error) {
    console.error("❌ Erreur getNotifications:", error.response ? JSON.stringify(error.response.data) : error.message);
    return res.status(500).json({ error: "Erreur interne du serveur" });
  }
});

exports.markNotificationsSeen = onRequest({
  region: "europe-west9",
  secrets: ["AIRTABLE_SECRET_KEY", "AIRTABLE_BASE_ID_SECURE"]
}, async (req, res) => {

  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") return res.status(204).send("");

  const authorizationHeader = req.headers.authorization;
  if (!authorizationHeader || !authorizationHeader.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Non autorisé" });
  }

  try {
    // Identité : jeton + fiche Coach Airtable (authentifierCoach), comme getNotifications.
    const auth = await authentifierCoach(req, res, creerBaseAirtable());
    if (!auth) return;
    const uid = auth.uid;

    await admin.firestore().doc(`coaches/${uid}`).update({
      notificationsLastSeenAt: admin.firestore.Timestamp.now(),
    });

    return res.status(200).json({ success: true });

  } catch (error) {
    console.error("❌ Erreur markNotificationsSeen:", error.message);
    return res.status(500).json({ error: "Erreur interne du serveur" });
  }
});
// ===== CLOUD FUNCTION v2: getCombatsATraiter =====
exports.getCombatsATraiter = onRequest({
  region: "europe-west9",
  secrets: ["AIRTABLE_SECRET_KEY", "AIRTABLE_BASE_ID_SECURE"]
}, async (req, res) => {

  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") return res.status(204).send("");

  const authorizationHeader = req.headers.authorization;
  if (!authorizationHeader || !authorizationHeader.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Non autorisé" });
  }

  try {
    // Identité : jeton + fiche Coach Airtable (authentifierCoach), plus coaches/{uid}.
    const auth = await authentifierCoach(req, res, creerBaseAirtable());
    if (!auth) return;
    const uid = auth.uid;
    const coachEmail = auth.email;

    const base = new Airtable({ apiKey: process.env.AIRTABLE_SECRET_KEY, requestTimeout: 10000 })
      .base(process.env.AIRTABLE_BASE_ID_SECURE);

    const now = new Date();

    // Préfiltre UID ou e-mail (n° 20, A7) ; le contrôle exact reste ci-dessous.
    const moi = coachsDemandes.coachConnecte(auth);
    const { A: coteA, B: coteB } = coachsDemandes.RESULTAT;
    const records = await base("Résultats").select({
      filterByFormula: coachsDemandes.formuleCoach(moi, [coteA, coteB]),
      fields: [
        "Combattants + date ", "Date du combat", "Type de combat", "Statut",
        "Email coach A", "Email coach B", "Boxeur A ", "Boxeur B",
        "Score saisi par Coach A", "Score saisi par Coach B",
        ...coachsDemandes.CHAMPS_RESULTAT,
      ],
    }).all();

    const combatsATraiter = records
      .map((record) => {
        const f = record.fields || {};
        return {
          id: record.id,
          combattants: f["Combattants + date "] || "",
          dateCombat: f["Date du combat"] || "",
          typeCombat: f["Type de combat"] || "",
          statut: f["Statut"] || "",
          // Côtés du coach, retirés de la réponse plus bas (A7)
          _estA: coachsDemandes.estAuCoach(f, coteA, moi),
          _estB: coachsDemandes.estAuCoach(f, coteB, moi),
          emailCoachA: Array.isArray(f["Email coach A"]) ? (f["Email coach A"][0] || "") : (f["Email coach A"] || ""),
emailCoachB: Array.isArray(f["Email coach B"]) ? (f["Email coach B"][0] || "") : (f["Email coach B"] || ""),
        // Le champ lookup s'appelle "Boxeur A " (espace final) dans Airtable
        boxeurA: Array.isArray(f["Boxeur A "]) ? (f["Boxeur A "][0]?.name || f["Boxeur A "][0] || "") : (f["Boxeur A "] || ""),
boxeurB: Array.isArray(f["Boxeur B"]) ? (f["Boxeur B"][0]?.name || f["Boxeur B"][0] || "") : (f["Boxeur B"] || ""),
          scoreSaisiCoachA: f["Score saisi par Coach A"] || null,
          scoreSaisiCoachB: f["Score saisi par Coach B"] || null,
        };
      })
      .filter((c) => {
        const isCoachA = c._estA;
        const isCoachB = c._estB;
        if (!isCoachA && !isCoachB) return false;

        // Déjà saisi par ce coach ?
        if (isCoachA && c.scoreSaisiCoachA) return false;
        if (isCoachB && c.scoreSaisiCoachB) return false;

        // Date du combat + 8h doit être passée
        if (!c.dateCombat) return false;
        const dateLimite = new Date(c.dateCombat);
        dateLimite.setHours(dateLimite.getHours() + 8);
        return dateLimite <= now;
      })
      .map(({ _estA, _estB, ...c }) => ({
        ...c,
        role: _estA ? 'A' : 'B',
      }));

    return res.status(200).json({ success: true, combatsATraiter });

  } catch (error) {
    console.error("❌ Erreur getCombatsATraiter:", error.response ? JSON.stringify(error.response.data) : error.message);
    return res.status(500).json({ error: "Erreur interne du serveur" });
  }
});

// ===== CLOUD FUNCTION v2: submitResultatCombat =====
exports.submitResultatCombat = onRequest({
  region: "europe-west9",
  secrets: ["AIRTABLE_SECRET_KEY", "AIRTABLE_BASE_ID_SECURE"]
}, async (req, res) => {

  res.set("Access-Control-Allow-Origin", "*");
  if (req.method === "OPTIONS") {
    res.set("Access-Control-Allow-Methods", "POST");
    res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
    return res.status(204).send("");
  }

  try {
    const base = creerBaseAirtable();
    const auth = await authentifierCoach(req, res, base);
    if (!auth) return;

    const { resultatId, scoreBoxeur, round, typeVictoire, commentaire, gagnant } = req.body || {};

    if (!estIdAirtable(resultatId)) return res.status(400).json({ error: "resultatId manquant ou invalide" });

    // Le côté A ou B est déduit de la fiche Résultats, pas du `role` envoyé par l'app.
    let resultat;
    try {
      resultat = await base("Résultats").find(resultatId);
    } catch (findError) {
      if (findError.statusCode === 404) return res.status(404).json({ error: "Combat introuvable" });
      throw findError;
    }
    const fResultat = resultat.fields || {};
    // UID du coach (via la demande liée) s'il est connu, sinon e-mail (A7)
    const moi = coachsDemandes.coachConnecte(auth);
    const estCoachA = coachsDemandes.estAuCoach(fResultat, coachsDemandes.RESULTAT.A, moi);
    const estCoachB = coachsDemandes.estAuCoach(fResultat, coachsDemandes.RESULTAT.B, moi);
    let role;
    if (estCoachA && estCoachB) {
      // Combat entre deux boxeurs du même coach : les deux côtés lui appartiennent,
      // le role envoyé par l'app ne sert qu'à choisir lequel il saisit.
      role = ["A", "B"].includes(req.body.role) ? req.body.role : null;
      if (!role) return res.status(400).json({ error: "role invalide" });
    } else if (estCoachA) {
      role = "A";
    } else if (estCoachB) {
      role = "B";
    } else {
      return res.status(403).json({ error: "Ce combat ne concerne pas ce coach" });
    }

    // Issue déclarée par le coach, du point de vue de son propre boxeur
    const RESULTATS = { monBoxeur: "Victoire", adversaire: "Défaite", nul: "Nul" };
    if (!RESULTATS[gagnant]) return res.status(400).json({ error: "gagnant invalide" });

    // Libellés du formulaire → options du select Airtable "Type de victoire Coach X"
    // (TKO est une option à part entière dans Airtable, distincte de KO)
    const TYPES_VICTOIRE = {
      "Aux points": "Points",
      "Points": "Points",
      "KO": "KO",
      "TKO": "TKO",
      "Abandon": "Abandon",
      "Disqualification": "Disqualification",
    };

    // Score et round sont facultatifs : vide ou non numérique → null (jamais NaN)
    const toInt = (val) => {
      const n = parseInt(val, 10);
      return Number.isNaN(n) ? null : n;
    };

    const apiKey = process.env.AIRTABLE_SECRET_KEY;
    const baseId = process.env.AIRTABLE_BASE_ID_SECURE;

    const todayStr = new Date().toISOString().split('T')[0];

    const fields = {
      [`Résultat Coach ${role}`]: RESULTATS[gagnant],
      [`Score Boxeur ${role}`]: toInt(scoreBoxeur),
      [`Round Coach ${role}`]: toInt(round),
      [`Type de victoire Coach ${role}`]: TYPES_VICTOIRE[typeVictoire] || null,
      [`Commentaire Coach ${role}`]: commentaire || "",
      [`Score saisi par Coach ${role}`]: todayStr,
    };

    console.log('📤 Submit résultat:', resultatId, '| fields:', JSON.stringify(fields));

    await axios.patch(
      `https://api.airtable.com/v0/${baseId}/Résultats/${resultatId}`,
      { fields },
      { headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" }, timeout: 10000 }
    );

    return res.status(200).json({ success: true });

  } catch (error) {
    console.error("❌ Erreur submitResultatCombat:", error.response ? JSON.stringify(error.response.data) : error.message);
    return res.status(500).json({ error: "Erreur interne du serveur" });
  }
});

// ===== Issue d'un combat (table Résultats) du point de vue d'un coach =====
// Partagé par getDashboardStats et getHistoriqueCombats pour qu'ils affichent
// toujours la même issue. Ordre de priorité :
// 1. la déclaration du coach ("Résultat Coach X"),
// 2. celle du coach adverse, inversée,
// 3. la comparaison des scores (anciennes saisies sans "Résultat Coach X").
// Une seule saisie suffit. Retourne issue = "Victoire" | "Défaite" | "Nul" | ""
// (vide = pas encore de résultat) et le type de victoire du vainqueur.
function determinerIssueCombat(f, moi) {
  const adv = moi === "A" ? "B" : "A";
  const INVERSE = { Victoire: "Défaite", Défaite: "Victoire", Nul: "Nul" };
  const monResultat = f[`Résultat Coach ${moi}`] || "";
  const resultatAdverse = f[`Résultat Coach ${adv}`] || "";
  const monScore = f[`Score Boxeur ${moi}`];
  const scoreAdverse = f[`Score Boxeur ${adv}`];

  let issue = "";
  if (monResultat) {
    issue = monResultat;
  } else if (resultatAdverse) {
    issue = INVERSE[resultatAdverse] || "";
  } else if (typeof monScore === "number" && typeof scoreAdverse === "number") {
    issue = monScore > scoreAdverse ? "Victoire" : monScore < scoreAdverse ? "Défaite" : "Nul";
  }

  // Les deux coachs peuvent avoir renseigné le type : on privilégie celui du
  // coach du vainqueur, sinon celui de l'autre coach.
  const monType = f[`Type de victoire Coach ${moi}`] || "";
  const typeAdverse = f[`Type de victoire Coach ${adv}`] || "";
  let typeVictoire = "";
  if (issue === "Victoire") typeVictoire = monType || typeAdverse;
  else if (issue === "Défaite") typeVictoire = typeAdverse || monType;

  return { issue, typeVictoire };
}

// ===== Combats enregistrés sur Hitting, par boxeur =====
// Rattache chaque combat de Résultats à une fiche Boxeurs via la demande de
// match liée : côté A = "Mon boxeur", côté B = "Boxeur adversaire" (liens vers
// Boxeurs). Les combats dont la demande ne porte pas ces liens (demandes créées
// avant leur ajout) ne sont rattachés à personne. L'issue vient de
// determinerIssueCombat, comme pour getDashboardStats et getHistoriqueCombats.
// Retourne Map<idBoxeur, { vicHitting, defHitting, nulsHitting, koHitting }>
// pour les seuls boxeurs de idsBoxeurs. Rien n'est écrit dans Airtable.
//
// Lectures (n° 20) : seulement les fiches liées aux boxeurs demandés, par
// identifiant, en suivant les liens inverses d'Airtable :
//   Boxeurs « Demandedematch 7 » = inverse de « Mon boxeur »,
//   Boxeurs « Demandedematch 8 » = inverse de « Boxeur adversaire »,
//   Demandedematch « Résultats » = inverse de Résultats « Demande de match ».
// Aucun filtre sur l'e-mail du coach : un boxeur garde l'historique de ses
// combats même s'il change de coach.
async function calculerStatsHittingParBoxeur(base, idsBoxeurs) {
  const stats = new Map();
  if (idsBoxeurs.size === 0) return stats;

  const fichesBoxeurs = await lireParIds(base, "Boxeurs", idsBoxeurs, ["Demandedematch 7", "Demandedematch 8"]);
  const idsDemandes = new Set();
  for (const boxeur of fichesBoxeurs) {
    const f = boxeur.fields || {};
    for (const id of [...(f["Demandedematch 7"] || []), ...(f["Demandedematch 8"] || [])]) idsDemandes.add(id);
  }

  const demandes = await lireParIds(base, "Demandedematch", idsDemandes, ["Mon boxeur", "Boxeur adversaire", "Résultats"]);
  const idsResultats = new Set();
  for (const demande of demandes) {
    for (const id of ((demande.fields || {})["Résultats"] || [])) idsResultats.add(id);
  }

  const resultats = await lireParIds(base, "Résultats", idsResultats, [
    "Demande de match",
    "Résultat Coach A", "Résultat Coach B",
    "Score Boxeur A", "Score Boxeur B",
    "Type de victoire Coach A", "Type de victoire Coach B",
  ]);

  const boxeursParDemande = new Map();
  for (const demande of demandes) {
    const f = demande.fields || {};
    boxeursParDemande.set(demande.id, {
      A: (f["Mon boxeur"] || [])[0] || null,
      B: (f["Boxeur adversaire"] || [])[0] || null,
    });
  }

  for (const resultat of resultats) {
    const f = resultat.fields || {};
    const demandeId = (f["Demande de match"] || [])[0];
    const combattants = demandeId ? boxeursParDemande.get(demandeId) : null;
    if (!combattants) continue;

    for (const cote of ["A", "B"]) {
      const idBoxeur = combattants[cote];
      if (!idBoxeur || !idsBoxeurs.has(idBoxeur)) continue;

      const { issue, typeVictoire } = determinerIssueCombat(f, cote);
      if (!issue) continue;

      const s = stats.get(idBoxeur) || { vicHitting: 0, defHitting: 0, nulsHitting: 0, koHitting: 0 };
      if (issue === "Victoire") {
        s.vicHitting++;
        // Même règle que getDashboardStats : KO = victoires par KO/TKO
        if (typeVictoire === "KO" || typeVictoire === "TKO") s.koHitting++;
      } else if (issue === "Défaite") {
        s.defHitting++;
      } else {
        s.nulsHitting++;
      }
      stats.set(idBoxeur, s);
    }
  }

  return stats;
}

// ===== CLOUD FUNCTION v2: getDashboardStats =====
exports.getDashboardStats = onRequest({
  region: "europe-west9",
  secrets: ["AIRTABLE_SECRET_KEY", "AIRTABLE_BASE_ID_SECURE"]
}, async (req, res) => {

  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") return res.status(204).send("");

  const authorizationHeader = req.headers.authorization;
  if (!authorizationHeader || !authorizationHeader.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Non autorisé" });
  }

  try {
    // Identité : jeton + fiche Coach Airtable (authentifierCoach), plus coaches/{uid}.
    const auth = await authentifierCoach(req, res, creerBaseAirtable());
    if (!auth) return;
    const uid = auth.uid;
    const coachEmail = auth.email;
    const airtableCoachId = auth.coach.id;

    const base = new Airtable({ apiKey: process.env.AIRTABLE_SECRET_KEY, requestTimeout: 10000 })
      .base(process.env.AIRTABLE_BASE_ID_SECURE);

    // ── Effectif total de boxeurs du club (champ "Boxeurs 2" sur la table Coach) ──
    let totalBoxeurs = 0;
    let idsBoxeursClub = new Set();
    // La fiche Coach vient d'authentifierCoach : plus de seconde lecture (n° 20).
    if (airtableCoachId) {
      const boxeursLies = (auth.coach.fields || {})["Boxeurs 2"];
      totalBoxeurs = Array.isArray(boxeursLies) ? boxeursLies.length : 0;
      idsBoxeursClub = new Set(Array.isArray(boxeursLies) ? boxeursLies : []);
    }

    // Préfiltre UID ou e-mail (n° 20, A7) ; le contrôle exact reste ci-dessous.
    const moi = coachsDemandes.coachConnecte(auth);
    const records = await base("Résultats").select({
      filterByFormula: coachsDemandes.formuleCoach(moi, [coachsDemandes.RESULTAT.A, coachsDemandes.RESULTAT.B]),
      fields: [
        ...coachsDemandes.CHAMPS_RESULTAT,
        "Email coach A", "Email coach B", "Boxeur A ", "Boxeur B",
        "Résultat Coach A", "Résultat Coach B",
        "Score Boxeur A", "Score Boxeur B",
        "Type de victoire Coach A", "Type de victoire Coach B",
      ],
    }).all();

    const extractStr = (val) => Array.isArray(val) ? (val[0]?.name || val[0] || "") : (val || "");

    let totalFights = 0;
    let totalWins = 0;
    let totalDefeats = 0;
    let totalDraws = 0;
    let totalKos = 0;
    const boxeursActifsSet = new Set();

    for (const record of records) {
      const f = record.fields || {};

      const isCoachA = coachsDemandes.estAuCoach(f, coachsDemandes.RESULTAT.A, moi);
      const isCoachB = coachsDemandes.estAuCoach(f, coachsDemandes.RESULTAT.B, moi);

      if (!isCoachA && !isCoachB) continue;

      const { issue, typeVictoire } = determinerIssueCombat(f, isCoachA ? "A" : "B");

      if (!issue) continue;

      totalFights++;

      // Le champ lookup s'appelle "Boxeur A " (espace final) dans Airtable
      const monIdBoxeur = extractStr(isCoachA ? f["Boxeur A "] : f["Boxeur B"]);
      if (monIdBoxeur) boxeursActifsSet.add(monIdBoxeur);

      if (issue === "Victoire") {
        totalWins++;
        // KO = uniquement les victoires de mes boxeurs par KO/TKO (pas les KO subis)
        if (typeVictoire === "KO" || typeVictoire === "TKO") totalKos++;
      } else if (issue === "Défaite") {
        totalDefeats++;
      } else {
        totalDraws++;
      }
    }

    // ── Palmarès initial saisi à la création de chaque boxeur (table Boxeurs) ──
    // S'ajoute aux combats comptés ci-dessus depuis Résultats. On ne retient que
    // les boxeurs liés au coach (champ "Boxeurs 2", même source que totalBoxeurs).
    // Les noms de champs se terminent par une espace : elle est indispensable.
    if (idsBoxeursClub.size > 0) {
      const nombre = (val) => {
        const n = Number(val);
        return Number.isFinite(n) ? n : 0;
      };
      // Seulement les boxeurs du club, par identifiant (n° 20)
      const boxeursRecords = await lireParIds(base, "Boxeurs", idsBoxeursClub, ["Victoires ", "Défaites ", "Nuls ", "KO "]);
      for (const boxeur of boxeursRecords) {
        if (!idsBoxeursClub.has(boxeur.id)) continue;
        const f = boxeur.fields || {};
        const vic = nombre(f["Victoires "]);
        const def = nombre(f["Défaites "]);
        const nul = nombre(f["Nuls "]);
        totalWins += vic;
        totalDefeats += def;
        totalDraws += nul;
        totalKos += nombre(f["KO "]);
        // Les pourcentages sont calculés sur totalFights : il doit inclure ces combats.
        totalFights += vic + def + nul;
      }
    }

    const pct =(n) => totalFights > 0 ? Math.round((n / totalFights) * 100) : 0;

    return res.status(200).json({
      success: true,
      stats: {
        totalFights,
        totalWins,
        totalDefeats,
        totalDraws,
        totalKos,
        victoryRate: pct(totalWins),
        defeatRate: pct(totalDefeats),
        drawRate: pct(totalDraws),
        koRate: pct(totalKos),
       activeBoxers: boxeursActifsSet.size,
        totalBoxeurs,
      },
    });

  } catch (error) {
    console.error("❌ Erreur getDashboardStats:", error.response ? JSON.stringify(error.response.data) : error.message);
    return res.status(500).json({ error: "Erreur interne du serveur" });
  }
});

exports.getHistoriqueCombats = onRequest({
  region: "europe-west9",
  secrets: ["AIRTABLE_SECRET_KEY", "AIRTABLE_BASE_ID_SECURE"]
}, async (req, res) => {

  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") return res.status(204).send("");

  const authorizationHeader = req.headers.authorization;
  if (!authorizationHeader || !authorizationHeader.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Non autorisé" });
  }

  try {
    // Identité : jeton + fiche Coach Airtable (authentifierCoach), plus coaches/{uid}.
    const auth = await authentifierCoach(req, res, creerBaseAirtable());
    if (!auth) return;
    const uid = auth.uid;
    const coachEmail = auth.email;
    const airtableCoachId = auth.coach.id;

    const base = new Airtable({ apiKey: process.env.AIRTABLE_SECRET_KEY, requestTimeout: 10000 })
      .base(process.env.AIRTABLE_BASE_ID_SECURE);

    // (n° 20) La lecture complète de Boxeurs qui calculait ici un « totalBoxeurs »
    // est supprimée : ce total n'était pas renvoyé, et il valait toujours 0
    // (la table Boxeurs n'a pas de champ « Liaison vers Coach »).

    // Préfiltre UID ou e-mail (n° 20, A7) ; le contrôle exact reste ci-dessous.
    const coachMoi = coachsDemandes.coachConnecte(auth);
    const records = await base("Résultats").select({
      filterByFormula: coachsDemandes.formuleCoach(coachMoi, [coachsDemandes.RESULTAT.A, coachsDemandes.RESULTAT.B]),
      fields: [
        ...coachsDemandes.CHAMPS_RESULTAT,
        "Email coach A", "Email coach B", "Combattants + date ", "Date du combat",
        "Type de combat", "Statut",
        "Résultat Coach A", "Résultat Coach B",
        "Score Boxeur A", "Score Boxeur B",
        "Type de victoire Coach A", "Type de victoire Coach B",
      ],
    }).all();

    const extractStr = (val) => Array.isArray(val) ? (val[0]?.name || val[0] || "") : (val || "");

    const combats = [];

    for (const record of records) {
      const f = record.fields || {};

      const isCoachA = coachsDemandes.estAuCoach(f, coachsDemandes.RESULTAT.A, coachMoi);
      const isCoachB = coachsDemandes.estAuCoach(f, coachsDemandes.RESULTAT.B, coachMoi);

      if (!isCoachA && !isCoachB) continue;

      const moi = isCoachA ? "A" : "B";
      const { issue, typeVictoire } = determinerIssueCombat(f, moi);

      if (!issue) continue;

      combats.push({
        id: record.id,
        // Le champ lookup s'appelle "Combattants + date " (espace final) dans Airtable
        titre: extractStr(f["Combattants + date "]),
        date: f["Date du combat"] || "",
        typeCombat: f["Type de combat"] || "",
        // Scores facultatifs : null si non saisis
        monScore: f[`Score Boxeur ${moi}`] ?? null,
        scoreAdverse: f[`Score Boxeur ${moi === "A" ? "B" : "A"}`] ?? null,
        // Libellé attendu par HistoriqueCombatsScreen pour un nul
        resultat: issue === "Nul" ? "Match nul" : issue,
        typeVictoire,
        statut: f["Statut"] || "",
      });
    }

    combats.sort((a, b) => new Date(b.date) - new Date(a.date));

    return res.status(200).json({ success: true, combats });

  } catch (error) {
    console.error("❌ Erreur getHistoriqueCombats:", error.response ? JSON.stringify(error.response.data) : error.message);
    return res.status(500).json({ error: "Erreur interne du serveur" });
  }
});

const nodemailer = require("nodemailer");

function generateCode() {
  return String(crypto.randomInt(100000, 1000000));
}

// ----- Limites d'envoi des codes de vérification (n° 13) -----
// Un document par clé dans limitesEnvoiCode/{cle} (collection fermée aux
// clients par les règles) : { envois: [horodatages ms des 24 dernières h], expireAt }.
// expireAt sert à la suppression automatique (TTL Firestore, à activer dans la console).
const MINUTE_MS = 60 * 1000;
const HEURE_MS = 60 * MINUTE_MS;
const JOUR_MS = 24 * HEURE_MS;
const LIMITES_ENVOI_CODE = {
  compte: { delaiMinMs: MINUTE_MS, parHeure: 5, par24h: 10 },
  email: { delaiMinMs: MINUTE_MS, parHeure: 5, par24h: 10 },
  ip: { delaiMinMs: 0, parHeure: 30, par24h: 100 },
  // Sous le quota Gmail (environ 500 e-mails par jour) pour protéger le compte d'envoi
  global: { delaiMinMs: 0, parHeure: Infinity, par24h: 300 },
};
const SEUIL_ALERTE_ENVOIS_GLOBAL = 240; // 80 % du plafond global

const empreinte = (valeur) => crypto.createHash("sha256").update(String(valeur)).digest("hex").slice(0, 40);

// IP du client : première valeur de x-forwarded-for (proxy de Cloud Functions).
// Elle peut être fournie par le client : la limite par IP n'est donc qu'une
// protection d'appoint, les limites par compte, par adresse et globale restent.
function ipClient(req) {
  const premiere = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return premiere || req.ip || "";
}

// Délai d'attente (ms) imposé par une clé, 0 si l'envoi est permis.
function attenteLimite(envois, limite, maintenant) {
  let attente = 0;
  if (envois.length > 0) {
    const ecoule = maintenant - Math.max(...envois);
    if (ecoule < limite.delaiMinMs) attente = limite.delaiMinMs - ecoule;
  }
  const derniereHeure = envois.filter((t) => maintenant - t < HEURE_MS);
  if (derniereHeure.length >= limite.parHeure) {
    attente = Math.max(attente, HEURE_MS - (maintenant - Math.min(...derniereHeure)));
  }
  if (envois.length >= limite.par24h) {
    attente = Math.max(attente, JOUR_MS - (maintenant - Math.min(...envois)));
  }
  return attente;
}

// Vérifie toutes les limites et, si l'envoi est permis, l'enregistre, dans une
// seule transaction. Retourne { autorise: true, totalGlobal } ou
// { autorise: false, attenteMs, cause }. Une erreur Firestore remonte.
async function reserverEnvoiCode({ uid, email, ip }) {
  const db = admin.firestore();
  const maintenant = Date.now();
  const cles = [
    ["compte", `uid_${uid}`],
    ["email", `email_${empreinte(email)}`],
    ["global", "global"],
  ];
  if (ip) cles.push(["ip", `ip_${empreinte(ip)}`]);

  return db.runTransaction(async (tx) => {
    const refs = cles.map(([type, id]) => ({ type, ref: db.doc(`limitesEnvoiCode/${id}`) }));
    const snaps = await Promise.all(refs.map((r) => tx.get(r.ref)));

    let attenteMs = 0;
    let cause = null;
    const etats = refs.map((r, i) => {
      const brut = snaps[i].exists ? snaps[i].get("envois") : null;
      const envois = (Array.isArray(brut) ? brut : []).filter((t) => typeof t === "number" && maintenant - t < JOUR_MS);
      const attente = attenteLimite(envois, LIMITES_ENVOI_CODE[r.type], maintenant);
      if (attente > attenteMs) { attenteMs = attente; cause = r.type; }
      return { ...r, envois };
    });
    if (attenteMs > 0) return { autorise: false, attenteMs, cause };

    const expireAt = admin.firestore.Timestamp.fromMillis(maintenant + JOUR_MS);
    for (const e of etats) tx.set(e.ref, { envois: [...e.envois, maintenant], expireAt });
    return { autorise: true, totalGlobal: etats.find((e) => e.type === "global").envois.length + 1 };
  });
}

function messageLimiteEnvoi(attenteMs) {
  if (attenteMs <= MINUTE_MS) return "Patientez une minute avant de demander un nouveau code.";
  const minutes = Math.ceil(attenteMs / MINUTE_MS);
  if (minutes < 60) return `Vous avez demandé trop de codes. Réessayez dans ${minutes} minutes.`;
  const heures = Math.ceil(minutes / 60);
  return `Vous avez demandé trop de codes. Réessayez dans ${heures} heure${heures > 1 ? "s" : ""}.`;
}

function getTransporter() {
  return nodemailer.createTransport({
    service: "gmail",
    auth: {
      user: process.env.GMAIL_USER,
      pass: process.env.GMAIL_APP_PASSWORD,
    },
  });
}

// ===== CLOUD FUNCTION v2: sendVerificationCode =====
exports.sendVerificationCode = onRequest({
  region: "europe-west9",
  secrets: ["GMAIL_USER", "GMAIL_APP_PASSWORD"],
}, async (req, res) => {

  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") return res.status(204).send("");

  const authorizationHeader = req.headers.authorization;
  if (!authorizationHeader || !authorizationHeader.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Non autorisé" });
  }

  try {
    const decoded = await admin.auth().verifyIdToken(authorizationHeader.split("Bearer ")[1]);
    const uid = decoded.uid;
    const email = decoded.email;
    if (!email) return res.status(400).json({ success: false, error: "Aucun e-mail associé à ce compte" });

    // Limites vérifiées avant tout envoi. Un envoi refusé ne remplace pas le
    // code déjà envoyé : il reste utilisable (les apps 1.0.5 et 1.0.6 ne lisent
    // pas cette réponse et affichent « Code envoyé » dans tous les cas).
    const reservation = await reserverEnvoiCode({
      uid,
      email: String(email).trim().toLowerCase(),
      ip: ipClient(req),
    });
    if (!reservation.autorise) {
      logger.info(`Envoi de code refusé pour ${uid} (limite ${reservation.cause})`, {
        event: "LIMITE_ENVOI_CODE", uid, cause: reservation.cause,
      });
      return res.status(429).json({
        success: false,
        code: "LIMITE_ENVOI_CODE",
        error: messageLimiteEnvoi(reservation.attenteMs),
        reessayerDansSecondes: Math.ceil(reservation.attenteMs / 1000),
      });
    }
    if (reservation.totalGlobal >= SEUIL_ALERTE_ENVOIS_GLOBAL) {
      logger.warn(`Plafond d'envoi des codes bientôt atteint : ${reservation.totalGlobal}/${LIMITES_ENVOI_CODE.global.par24h} sur 24 h`, {
        event: "PLAFOND_ENVOI_CODES_PROCHE", total: reservation.totalGlobal, plafond: LIMITES_ENVOI_CODE.global.par24h,
      });
    }

    const code = generateCode();
    const expiresAt = admin.firestore.Timestamp.fromMillis(Date.now() + 10 * 60 * 1000);

    await admin.firestore().doc(`emailVerifications/${uid}`).set({
      code,
      email,
      expiresAt,
      attempts: 0,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    const transporter = getTransporter();
    await transporter.sendMail({
      from: `"Hitting" <${process.env.GMAIL_USER}>`,
      to: email,
      subject: "Votre code de vérification Hitting",
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 480px; margin: 0 auto;">
          <h2 style="color: #E53935;">Vérification de votre email</h2>
          <p>Voici votre code de vérification :</p>
          <div style="font-size: 32px; font-weight: bold; letter-spacing: 8px; background: #F5F0EB; padding: 20px; text-align: center; border-radius: 12px; margin: 20px 0;">
            ${code}
          </div>
          <p style="color: #888; font-size: 13px;">Ce code expire dans 10 minutes. Si vous n'êtes pas à l'origine de cette demande, ignorez cet email.</p>
        </div>
      `,
    });

    return res.status(200).json({ success: true });
  } catch (error) {
    console.error("❌ Erreur sendVerificationCode:", error.message);
    return res.status(500).json({ error: "Erreur lors de l'envoi du code" });
  }
});

// ===== CLOUD FUNCTION v2: verifyEmailCode =====
exports.verifyEmailCode = onRequest({
  region: "europe-west9",
}, async (req, res) => {

  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") return res.status(204).send("");

  const authorizationHeader = req.headers.authorization;
  if (!authorizationHeader || !authorizationHeader.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Non autorisé" });
  }

  try {
    const decoded = await admin.auth().verifyIdToken(authorizationHeader.split("Bearer ")[1]);
    const uid = decoded.uid;
    const { code } = req.body;

    if (!code) return res.status(400).json({ success: false, error: "Code manquant" });

    const docRef = admin.firestore().doc(`emailVerifications/${uid}`);
    const docSnap = await docRef.get();

    if (!docSnap.exists) {
      return res.status(400).json({ success: false, error: "Aucun code en attente. Redemandez un code." });
    }

    const data = docSnap.data();

    if (data.expiresAt.toMillis() < Date.now()) {
      await docRef.delete();
      return res.status(400).json({ success: false, error: "Code expiré. Redemandez un code." });
    }

    if (data.attempts >= 5) {
      await docRef.delete();
      return res.status(400).json({ success: false, error: "Trop de tentatives. Redemandez un code." });
    }

    if (data.code !== code) {
      await docRef.update({ attempts: admin.firestore.FieldValue.increment(1) });
      return res.status(400).json({ success: false, error: "Code incorrect." });
    }

    await admin.auth().updateUser(uid, { emailVerified: true });
    await docRef.delete();

    return res.status(200).json({ success: true });
  } catch (error) {
    console.error("❌ Erreur verifyEmailCode:", error.message);
    return res.status(500).json({ error: "Erreur lors de la vérification" });
  }
});

exports.notifyBoxeurStatus = onRequest({
  region: "europe-west9",
  secrets: ["AIRTABLE_WEBHOOK_SECRET"],
}, async (req, res) => {
  res.set("Access-Control-Allow-Origin", "*");
  if (req.method === "OPTIONS") {
    res.set("Access-Control-Allow-Methods", "POST");
    res.set("Access-Control-Allow-Headers", "Content-Type, x-webhook-secret");
    return res.status(204).send("");
  }

  const secret = req.headers['x-webhook-secret'];
  if (secret !== process.env.AIRTABLE_WEBHOOK_SECRET) {
    return res.status(401).json({ error: "Non autorisé" });
  }

  try {
    const { coachEmail, boxeurNom, statut, motif } = req.body;
    if (!coachEmail || !statut) return res.status(400).json({ error: "Paramètres manquants" });

    const token = await getCoachPushTokenByEmail(coachEmail);
    const title = statut === 'Validé' ? '✅ Boxeur validé' : '❌ Boxeur refusé';
    const body = statut === 'Validé'
      ? `${boxeurNom} a été ajouté à votre effectif`
      : `${boxeurNom} : ${motif || 'voir détails dans l\'app'}`;

    await sendPushNotification(token, title, body, { type: 'boxeur_statut' });
    return res.status(200).json({ success: true });
  } catch (error) {
    console.error("❌ Erreur notifyBoxeurStatus:", error.message);
    return res.status(500).json({ error: "Erreur interne" });
  }
});
// ===== CLOUD FUNCTION v2: checkConflitBoxeur =====
exports.checkConflitBoxeur = onRequest({
  region: "europe-west9",
  secrets: ["AIRTABLE_SECRET_KEY", "AIRTABLE_BASE_ID_SECURE"]
}, async (req, res) => {

  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") return res.status(204).send("");

  const authorizationHeader = req.headers.authorization;
  if (!authorizationHeader || !authorizationHeader.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Non autorisé" });
  }

  try {
    // Identité : jeton + fiche Coach Airtable (authentifierCoach), plus coaches/{uid}.
    const auth = await authentifierCoach(req, res, creerBaseAirtable());
    if (!auth) return;
    const uid = auth.uid;
    const coachEmail = auth.email;

    const { nom, prenom, date } = req.query;
    if (!nom || !prenom || !date) {
      return res.status(400).json({ error: "nom, prenom et date sont requis" });
    }

    const normalizeNom = (str) => str.toLowerCase().trim().split(/\s+/).sort().join(' ');
    const monBoxeurNormalized = normalizeNom(`${prenom} ${nom}`);

    const base = new Airtable({ apiKey: process.env.AIRTABLE_SECRET_KEY, requestTimeout: 10000 })
      .base(process.env.AIRTABLE_BASE_ID_SECURE);

    // Seulement les demandes envoyées par ce coach (préfiltre UID ou e-mail,
    // n° 20, A7) ; le contrôle exact reste ci-dessous.
    const moi = coachsDemandes.coachConnecte(auth);
    const { demandeur } = coachsDemandes.DEMANDE;
    const records = await base("Demandedematch").select({
      filterByFormula: `AND(OR({Statut} = "En attente", {Statut} = "Accepté"), ${coachsDemandes.formuleCoach(moi, [demandeur])})`,
      fields: ["Date souhaitée", "Email Coach 1", "Prénom de mon boxeur", "Nom de mon boxeur", "Statut", "Coach demandeur", "UID coach demandeur"],
    }).all();

    let conflit = null;

    for (const record of records) {
      const f = record.fields || {};
      const dateDemande = f["Date souhaitée"] || "";
      if (!dateDemande || !dateDemande.startsWith(date)) continue;

      const boxeurNomDemande = normalizeNom(`${f["Prénom de mon boxeur"] || ""} ${f["Nom de mon boxeur"] || ""}`);

      // Le boxeur en question est-il "mon boxeur" sur une autre demande de ce coach à cette date ?
      const estMonBoxeur = coachsDemandes.estAuCoach(f, demandeur, moi) && boxeurNomDemande === monBoxeurNormalized;

      if (!estMonBoxeur) continue;

      const statut = f["Statut"] || "";
      if (statut === "Accepté") {
        conflit = "confirme";
        break; // priorité maximale, on arrête la recherche
      } else if (statut === "En attente" && conflit !== "confirme") {
        conflit = "attente";
      }
    }

    return res.status(200).json({ success: true, conflit });

  } catch (error) {
    console.error("❌ Erreur checkConflitBoxeur:", error.response ? JSON.stringify(error.response.data) : error.message);
    return res.status(500).json({ error: "Erreur interne du serveur" });
  }
  
}
);