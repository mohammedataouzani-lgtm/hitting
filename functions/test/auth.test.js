// Tests des contrôles d'autorisation des Cloud Functions HTTP.
//
// Aucun accès réseau : firebase-admin, airtable, axios et firebase-functions
// sont remplacés par des doublures, puis les handlers de ../index.js sont
// appelés directement. Le document Firestore simulé contient volontairement
// l'identifiant Airtable d'un autre coach et un autre club : les tests
// vérifient que le serveur ne s'en sert pas.
//
// Lancement (depuis functions/) : npm test
const Module = require("module");
const path = require("path");
const assert = require("assert");

// ---------- Données simulées ----------
const TOKENS = {
  "tok-alice": { uid: "uidAlice", email: "alice@club.fr", email_verified: true },
  "tok-bob": { uid: "uidBob", email: "bob@club.fr", email_verified: true },
  "tok-orphan": { uid: "uidOrphan", email: "orphan@club.fr", email_verified: true },
  // E-mail changé dans Firebase Auth mais pas dans Airtable
  "tok-alice-nouvelle": { uid: "uidAlice", email: "alice.nouvelle@club.fr", email_verified: true },
  "tok-bob-nouveau": { uid: "uidBob", email: "bob.nouveau@club.fr", email_verified: true },
  // Réauthentifiés à l'instant (auth_time récent)
  "tok-alice-recent": { uid: "uidAlice", email: "alice@club.fr", email_verified: true, auth_time: Math.floor(Date.now() / 1000) },
  "tok-orphan-recent": { uid: "uidOrphan", email: "orphan@club.fr", email_verified: true, auth_time: Math.floor(Date.now() / 1000) },
  // E-mail non vérifié : adresse d'une fiche Coach Airtable sans compte Firebase
  "tok-carole": { uid: "uidCarole", email: "carole@club.fr", email_verified: false },
  // Jeton émis avant verifyEmailCode (email_verified figé à false), compte vérifié depuis
  "tok-alice-perime": { uid: "uidAlice", email: "alice@club.fr", email_verified: false },
  // Jeton périmé portant une autre adresse que celle, vérifiée, du compte
  "tok-alice-perime-autre": { uid: "uidAlice", email: "alice.ancienne@club.fr", email_verified: false },
  // Jeton dont le compte Auth n'existe plus
  "tok-fantome": { uid: "uidFantome", email: "fantome@club.fr", email_verified: false },
  // Nouveau coach qui vient de valider son code (jeton non rafraîchi)
  "tok-nouveau": { uid: "uidNouveau", email: "nouveau@club.fr", email_verified: false },
  // Même adresse, autre compte (compte supprimé puis recréé)
  "tok-nouveau-bis": { uid: "uidNouveauBis", email: "Nouveau@Club.fr", email_verified: false },
  "tok-autre": { uid: "uidAutre", email: "autre@club.fr", email_verified: false },
};
const ID = (n) => "rec" + String(n).padStart(14, "0");
const COACH_ALICE = ID(1), COACH_BOB = ID(2);
const CLUB_ALICE = ID(10), CLUB_PIRATE = ID(11);
const BOX_ALICE = ID(20), BOX_BOB = ID(21);
const COACH_CAROLE = ID(5), BOX_CAROLE = ID(24), CLUB_LIBRE = ID(13);
const DEMANDE = ID(30), RESULTAT = ID(40), MATCH = ID(50), ATTENTE_ALICE = ID(60);

// Document coach piégé, servi pour tout chemin absent de firestoreDocs :
// e-mail, fiche Airtable et club d'un autre coach.
const DOC_PIEGE = { email: "victime@club.fr", airtableRecordId: COACH_BOB, clubId: CLUB_PIRATE };
// Fiche Boxeurs complète et validée : Homme senior de 81 kg, sauf `champs`
const ficheBoxeur = (coachId, emailCoach, clubId, prenom, nom, champs = {}) => ({
  "statut validation": "Validé", Coach: [coachId], "Email du coach ": [emailCoach],
  "Liaison vers Club": [clubId], "Nom du club (from Liaison vers Club)": [`Club ${clubId.slice(-2)}`],
  "Prénom": prenom, "Nom du boxeur": nom, Sexe: "Homme", "Date de naissance": "2000-05-10", Poids: 81, ...champs,
});
let tables, firestoreDocs, authUsers, echecUpdateAirtable, echecGetUser, echecTransaction;
// Horloge simulée : Date.now() avance de `decalageHorloge` ms
const vraiNow = Date.now;
let decalageHorloge = 0;
Date.now = () => vraiNow() + decalageHorloge;
const mailsEnvoyes = [];
let echecSignature = false;
let echecVersionFiche = false;
// Comportement réel d'Airtable (14 et 15/12/2026) : find() sur une fiche
// supprimée répond 403 INVALID_PERMISSIONS_OR_MODEL_NOT_FOUND, pas 404.
let airtable403SiAbsente = false;
let echecDestroy = null; // statut HTTP renvoyé par destroy(), ou null
let reponsePatch = {}; // réponse d'Airtable à axios.patch
let echecAxiosPost = null; // réponse d'erreur d'axios.post, ou null
function resetTables() {
  firestoreDocs = {};
  authUsers = {
    uidAlice: { email: "alice@club.fr", emailVerified: true },
    uidBob: { email: "bob@club.fr", emailVerified: true },
    uidOrphan: { email: "orphan@club.fr", emailVerified: true },
    uidCarole: { email: "carole@club.fr", emailVerified: false },
    uidNouveau: { email: "nouveau@club.fr", emailVerified: true },
  };
  echecUpdateAirtable = false;
  echecGetUser = false;
  echecTransaction = false;
  echecSignature = false;
  echecVersionFiche = false;
  airtable403SiAbsente = false;
  echecDestroy = null;
  echecAxiosPost = null;
  cacheFicheCoach.vider();
  decalageHorloge = 0;
  mailsEnvoyes.length = 0;
  delete process.env.CHANGEMENT_EMAIL_OUVERT;
  tables = {
    Coach: [
      { id: COACH_ALICE, fields: { Email: "Alice@Club.fr", "Firebase UID": "uidAlice", Club: [CLUB_ALICE] } },
      { id: COACH_BOB, fields: { Email: "bob@club.fr", "Firebase UID": "uidBob", Club: [ID(12)] } },
      // Coach présent dans Airtable, sans compte Firebase
      { id: COACH_CAROLE, fields: { Email: "carole@club.fr", Club: [ID(14)] } },
    ],
    Club: [{ id: CLUB_LIBRE, fields: { "Nom du club": "Club libre" } }],
    Boxeurs: [
      { id: BOX_ALICE, fields: ficheBoxeur(COACH_ALICE, "alice@club.fr", CLUB_ALICE, "Jean Pierre", "Dupont", { Palmares: "9V-8D-7N (6KO)" }) },
      { id: BOX_BOB, fields: ficheBoxeur(COACH_BOB, "Bob@club.fr", ID(12), "Karim", "Benali", { Palmares: "3V-2D-1N (0KO)" }) },
      { id: BOX_CAROLE, fields: ficheBoxeur(COACH_CAROLE, "carole@club.fr", ID(14), "Lina", "Martin", { Sexe: "Femme", Poids: 58 }) },
    ],
    // Plus lue par le serveur : gardée pour la comparaison avec l'index.js d'avant A5
    "Matchs possibles": [
      {
        id: MATCH,
        fields: {
          "Email coach 1": ["alice@club.fr"], "Email coach 2": ["Bob@club.fr"],
          "Boxeur 1": [BOX_ALICE], "Boxeur 2": [BOX_BOB],
          "Nom et prénom boxeur 1": "Dupont Jean Pierre", "Nom et prénom boxeur 2 ": "Benali Karim",
        },
      },
    ],
    Demandedematch: [
      { id: DEMANDE, fields: { "Email Coach 1": "alice@club.fr", "Email coach 2": "bob@club.fr" } },
    ],
    "Résultats": [
      { id: RESULTAT, fields: { "Email coach A": ["alice@club.fr"], "Email coach B": ["bob@club.fr"] } },
    ],
    "Boxeurs en attente": [
      { id: ATTENTE_ALICE, fields: { "Liaison vers Coach": [COACH_ALICE], "Statut de validation": "En attente" } },
    ],
  };
}
const calls = [];

// Évaluation des formules Airtable, limitée à ce que le serveur écrit :
// AND, OR, NOT, FIND, LOWER, TRIM, ARRAYJOIN, RECORD_ID, `=`, `&`.
// ARRAYJOIN d'un lien vers Coach renvoie les e-mails, comme dans Airtable
// (le champ principal de Coach est Email). Toute autre formule (dates…) n'est
// pas évaluée : la table entière est renvoyée, le code doit alors faire le
// contrôle exact lui-même. FIND ne fait qu'un préfiltre : il accepte aussi
// « ba@club.fr » pour « a@club.fr ».
class FormuleNonEvaluee extends Error {}
function evaluerFormule(rec, s) {
  let i = 0;
  const ws = () => { while (i < s.length && /\s/.test(s[i])) i++; };
  const texte = (v) => {
    if (v && typeof v === "object" && "champ" in v) v = v.valeur;
    if (Array.isArray(v)) return v.map((x) => (x && x.name) || x).join(", ");
    if (v === undefined || v === null) return "";
    return String(v);
  };
  const vrai = (v) => (typeof v === "object" && v !== null ? texte(v) !== "" : !!v);
  const appliquer = (nom, args) => {
    switch (nom) {
      case "AND": return args.every(vrai);
      case "OR": return args.some(vrai);
      case "NOT": return !vrai(args[0]);
      case "FIND": return texte(args[1]).indexOf(texte(args[0])) + 1;
      case "LOWER": return texte(args[0]).toLowerCase();
      case "TRIM": return texte(args[0]).trim();
      case "RECORD_ID": return rec.id;
      case "ARRAYJOIN": {
        const v = args[0] && args[0].valeur;
        const liste = Array.isArray(v) ? v : (v === undefined ? [] : [v]);
        return liste.map((x) => { const c = (tables.Coach || []).find((r) => r.id === x); return c ? c.fields.Email || "" : x; }).join(", ");
      }
      default: throw new FormuleNonEvaluee(nom);
    }
  };
  function primaire() {
    ws();
    if (s[i] === '"') {
      i++; let v = "";
      while (s[i] !== '"') { if (i >= s.length) throw new FormuleNonEvaluee("chaîne"); if (s[i] === "\\") i++; v += s[i++]; }
      i++; return v;
    }
    if (s[i] === "{") { const j = s.indexOf("}", i); const champ = s.slice(i + 1, j); i = j + 1; return { champ, valeur: rec.fields[champ] }; }
    const m = /^[A-Z_]+/.exec(s.slice(i));
    if (!m) throw new FormuleNonEvaluee(s.slice(i, i + 12));
    i += m[0].length; ws();
    if (s[i] !== "(") throw new FormuleNonEvaluee(m[0]);
    i++; ws();
    const args = [];
    if (s[i] !== ")") for (;;) { args.push(expression()); ws(); if (s[i] === ",") { i++; continue; } break; }
    ws(); if (s[i] !== ")") throw new FormuleNonEvaluee(")");
    i++;
    return appliquer(m[0], args);
  }
  function concat() { let g = primaire(); ws(); while (s[i] === "&") { i++; g = texte(g) + texte(primaire()); ws(); } return g; }
  function expression() { const g = concat(); ws(); if (s[i] === "=") { i++; return texte(g) === texte(concat()); } return g; }
  const v = expression(); ws();
  if (i !== s.length) throw new FormuleNonEvaluee("fin");
  return vrai(v);
}
function matchFormula(rec, formula) {
  if (!formula) return true;
  try { return evaluerFormule(rec, formula); } catch (e) { if (e instanceof FormuleNonEvaluee) return true; throw e; }
}

function fakeBase(tableName) {
  const rows = () => tables[tableName] || [];
  return {
    select: (opts = {}) => ({
      all: async () => {
        const lignes = rows().filter((r) => matchFormula(r, opts.filterByFormula)).slice(0, opts.maxRecords || 1e9);
        calls.push({ op: "select", table: tableName, opts, lignes: lignes.length });
        return lignes.map((r) => ({ ...r, _rawJson: { createdTime: "2026-01-01" } }));
      },
    }),
    find: async (id) => {
      calls.push({ op: "find", table: tableName, id });
      const r = rows().find((x) => x.id === id);
      if (!r && airtable403SiAbsente) { const e = new Error("You are not authorized to perform this operation"); e.statusCode = 403; throw e; }
      if (!r) { const e = new Error("NOT_FOUND"); e.statusCode = 404; throw e; }
      return r;
    },
    create: async (fields) => { calls.push({ op: "create", table: tableName, fields }); return { id: ID(99) }; },
    update: async (id, fields) => {
      if (echecUpdateAirtable) throw new Error(typeof echecUpdateAirtable === "string" ? echecUpdateAirtable : "Airtable indisponible");
      calls.push({ op: "update", table: tableName, id, fields }); return { id };
    },
    destroy: async (id) => {
      if (echecDestroy) { const e = new Error(echecDestroy === 403 ? "You are not authorized to perform this operation" : "NOT_FOUND"); e.statusCode = echecDestroy; throw e; }
      calls.push({ op: "destroy", table: tableName, id }); return { id };
    },
  };
}

const mocks = {
  "firebase-functions/v2/https": { onRequest: (opts, h) => h },
  "firebase-functions/v2/firestore": { onDocumentCreated: (o, h) => h, onDocumentUpdated: (o, h) => h },
  "firebase-functions/v2": { setGlobalOptions: () => {} },
  "firebase-functions/v2/scheduler": { onSchedule: (o, h) => h },
  "firebase-functions": { logger: {
    error: (...a) => calls.push({ op: "log", a }),
    warn: (...a) => calls.push({ op: "warn", a }),
    info: () => {},
  } },
  nodemailer: { createTransport: () => ({ sendMail: async (m) => { mailsEnvoyes.push(m); return {}; } }) },
  axios: {
    post: async (url, body) => {
      calls.push({ op: "axios.post", url, body });
      if (echecAxiosPost) { const e = new Error("Request failed"); e.response = echecAxiosPost; throw e; }
      return { data: { id: ID(98) } };
    },
    patch: async (url, body) => { calls.push({ op: "axios.patch", url, body }); return { data: reponsePatch }; },
    get: async (url) => { calls.push({ op: "axios.get", url }); return { data: {} }; },
    delete: async (url) => { calls.push({ op: "axios.delete", url }); return {}; },
  },
  airtable: function Airtable() { return { base: () => fakeBase }; },
  "firebase-admin": {
    initializeApp: () => {},
    auth: () => ({
      verifyIdToken: async (t) => { if (!TOKENS[t]) throw new Error("bad token"); return TOKENS[t]; },
      deleteUser: async (uid) => calls.push({ op: "deleteUser", uid }),
      getUser: async (uid) => {
        calls.push({ op: "getUser", uid });
        if (echecGetUser) throw new Error("Auth indisponible");
        if (!authUsers[uid]) { const e = new Error("no user"); e.code = "auth/user-not-found"; throw e; }
        return { uid, ...authUsers[uid] };
      },
      updateUser: async (uid, props) => {
        if (props.email && Object.entries(authUsers).some(([u, x]) => u !== uid && x.email === props.email)) {
          const e = new Error("exists"); e.code = "auth/email-already-exists"; throw e;
        }
        calls.push({ op: "updateUser", uid, props });
        Object.assign(authUsers[uid], props);
      },
    }),
    firestore: Object.assign(() => ({
      doc: (p) => {
        const data = () => (p in firestoreDocs ? firestoreDocs[p] : DOC_PIEGE);
        return {
          path: p,
          get: async () => {
            calls.push({ op: "fs.get", p });
            if (echecVersionFiche && p.startsWith("versionsFicheCoach/")) throw new Error("Firestore indisponible");
            const d = data(); return { exists: !!d, data: () => d, get: (k) => (d ? d[k] : undefined) }; },
          update: async (v) => { calls.push({ op: "fs.update", p, v }); },
          set: async (v) => { calls.push({ op: "fs.set", p, v }); firestoreDocs[p] = v; },
          delete: async () => calls.push({ op: "fs.delete", p }),
        };
      },
      collection: (nom) => {
        const filtres = [];
        const q = {
          where: (champ, op, valeur) => { filtres.push([champ, valeur]); return q; },
          limit: () => q,
          select: () => q,
          get: async () => {
            const docs = Object.entries(firestoreDocs)
              .filter(([chemin, d]) => chemin.startsWith(`${nom}/`) && d && filtres.every(([c, v]) => d[c] === v))
              .map(([chemin, d]) => ({ id: chemin.slice(nom.length + 1), data: () => d, get: (k) => d[k] }));
            return { empty: docs.length === 0, docs, forEach: (f) => docs.forEach(f) };
          },
        };
        return q;
      },
      runTransaction: async (f) => {
        if (echecTransaction) throw new Error("Firestore indisponible");
        // Écritures appliquées à la fin, comme une vraie transaction
        const ecritures = [];
        const resultat = await f({
          get: async (ref) => ref.get(),
          set: (ref, v) => { calls.push({ op: "tx.set", p: ref.path, v }); ecritures.push([ref.path, v]); },
        });
        for (const [p, v] of ecritures) firestoreDocs[p] = v;
        return resultat;
      },
    }), {
      FieldValue: { serverTimestamp: () => "horodatage-serveur", increment: (n) => ({ increment: n }) },
      Timestamp: { fromMillis: (ms) => ({ toMillis: () => ms }), now: () => "horodatage-now" },
    }),
    storage: () => ({ bucket: () => ({ name: "b", file: (nom) => ({
      save: async (contenu, opts = {}) => { calls.push({ op: "storage.save", nom, contentType: (opts.metadata || {}).contentType, taille: contenu.length }); },
      makePublic: async () => { calls.push({ op: "storage.makePublic", nom }); },
      getSignedUrl: async (opts) => {
        calls.push({ op: "storage.sign", nom, opts });
        if (echecSignature) { const e = new Error(`Permission iam.serviceAccounts.signBlob denied on ${nom}`); e.code = 403; throw e; }
        return [`https://storage.googleapis.com/b/${nom}?X-Goog-Signature=abc`];
      },
    }) }) }),
  },
};
const origLoad = Module._load;
Module._load = function (request, ...rest) { return mocks[request] || origLoad.call(this, request, ...rest); };

// Les handlers journalisent beaucoup : on coupe console.log pendant les appels.
const consoleLog = console.log;
const fns = require(path.join(__dirname, "..", "index.js"));
const cacheFicheCoach = require(path.join(__dirname, "..", "cacheFicheCoach.js"));

// Mesure avant/après de l'étape A5 (n° 20) : l'index.js d'avant A5 est relu
// dans git et chargé avec les mêmes doublures. Sans git, la comparaison est
// sautée (seules les vérifications « après » s'exécutent).
const REF_AVANT_A5 = "ceff8d5";
function chargerIndexAvantA5() {
  try {
    const src = require("child_process").execFileSync("git", ["show", `${REF_AVANT_A5}:functions/index.js`],
      { cwd: __dirname, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    const fichier = path.join(__dirname, "..", "index.js");
    const m = new Module(fichier, module);
    m.filename = fichier;
    m.paths = Module._nodeModulePaths(path.dirname(fichier));
    m._compile(src, fichier);
    return m.exports;
  } catch (e) {
    return null;
  }
}
let moduleTeste = null; // null = index.js actuel

async function call(fn, token, body = {}, entetes = {}, query = {}) {
  const res = {
    statusCode: 200, body: null, set() {},
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
    send(b) { this.body = b; return this; },
  };
  const req = { method: "POST", headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...entetes }, body, query };
  calls.length = 0;
  console.log = () => {};
  try { await (moduleTeste || fns)[fn](req, res); } finally { console.log = consoleLog; }
  return res;
}

const demandeCreee = () => {
  const c = calls.find((x) => x.op === "axios.post" && x.url.includes("Demandedematch"));
  return c ? c.body.fields : null;
};

const results = [];
async function test(name, f) {
  resetTables();
  try { await f(); results.push(`✅ ${name}`); } catch (e) { results.push(`❌ ${name}\n     ${e.message}`); }
}

(async () => {
  // --- authentifierCoach (via updateDemandeMatch / addBoxeurEnAttente) ---
  await test("sans jeton → 401", async () => {
    assert.strictEqual((await call("updateDemandeMatch", null)).statusCode, 401);
  });
  await test("jeton invalide → 401", async () => {
    assert.strictEqual((await call("updateDemandeMatch", "tok-faux")).statusCode, 401);
  });
  await test("aucune fiche Coach → 403", async () => {
    assert.strictEqual((await call("updateDemandeMatch", "tok-orphan", { demandeId: DEMANDE, statut: "Accepté" })).statusCode, 403);
  });
  await test("e-mail Airtable avec majuscules reconnu (Alice@Club.fr)", async () => {
    const r = await call("addBoxeurEnAttente", "tok-alice", { nom: "X" });
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
  });
  await test("deux fiches pour un e-mail, aucune avec le bon UID → 403 + log", async () => {
    tables.Coach.push({ id: ID(3), fields: { Email: "bob@club.fr", "Firebase UID": "autre" } });
    tables.Coach[1].fields["Firebase UID"] = "encore-autre";
    const r = await call("updateDemandeMatch", "tok-bob", { demandeId: DEMANDE, statut: "Accepté" });
    assert.strictEqual(r.statusCode, 403);
    assert.ok(calls.some((c) => c.op === "log"));
  });
  await test("deux fiches pour un e-mail, une avec le bon UID → acceptée", async () => {
    tables.Coach.push({ id: ID(3), fields: { Email: "bob@club.fr", "Firebase UID": "autre" } });
    const r = await call("updateDemandeMatch", "tok-bob", { demandeId: DEMANDE, statut: "Accepté" });
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
  });

  // --- updateDemandeMatch ---
  await test("updateDemandeMatch : le demandeur ne peut pas s'auto-accepter → 403", async () => {
    const r = await call("updateDemandeMatch", "tok-alice", { demandeId: DEMANDE, statut: "Accepté" });
    assert.strictEqual(r.statusCode, 403);
    assert.ok(!calls.some((c) => c.op === "axios.patch"));
  });
  await test("updateDemandeMatch : le destinataire accepte → 200 + patch", async () => {
    const r = await call("updateDemandeMatch", "tok-bob", { demandeId: DEMANDE, statut: "Accepté" });
    assert.strictEqual(r.statusCode, 200);
    assert.ok(calls.some((c) => c.op === "axios.patch" && c.url.endsWith(DEMANDE)));
  });
  await test("updateDemandeMatch : demande inexistante → 404", async () => {
    assert.strictEqual((await call("updateDemandeMatch", "tok-bob", { demandeId: ID(777), statut: "Refusé" })).statusCode, 404);
  });

  // --- submitResultatCombat ---
  await test("submitResultatCombat : Bob envoie role=A, écrit quand même côté B", async () => {
    const r = await call("submitResultatCombat", "tok-bob", { resultatId: RESULTAT, role: "A", gagnant: "monBoxeur" });
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    const p = calls.find((c) => c.op === "axios.patch");
    assert.ok(p.body.fields["Résultat Coach B"] === "Victoire" && !("Résultat Coach A" in p.body.fields), JSON.stringify(p.body.fields));
  });
  await test("submitResultatCombat : coach étranger au combat → 403", async () => {
    tables.Coach.push({ id: ID(4), fields: { Email: "orphan@club.fr", "Firebase UID": "uidOrphan" } });
    const r = await call("submitResultatCombat", "tok-orphan", { resultatId: RESULTAT, role: "A", gagnant: "monBoxeur" });
    assert.strictEqual(r.statusCode, 403);
  });

  // --- addDemandeMatch, app récente (IDs fournis) ---
  await test("addDemandeMatch : e-mails pris du jeton et de la fiche du boxeur adverse, pas du client", async () => {
    const r = await call("addDemandeMatch", "tok-alice", { boxeurId: BOX_ALICE, adversaireId: BOX_BOB, emailCoach1: "pirate@x.fr", emailCoach2: "spam@x.fr" });
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    const f = demandeCreee();
    assert.strictEqual(f["Email Coach 1"], "alice@club.fr");
    assert.strictEqual(f["Email coach 2"], "bob@club.fr");
  });
  const CLUBS_ET_CATEGORIES = ["Club du boxeur", "Club boxeur adversaire", "Catégorie de poids demandeur", "Catégorie de poids adversaire"];
  const clubsEtCategories = () => CLUBS_ET_CATEGORIES.map((c) => demandeCreee()[c]);
  const valeursApp = { clubBoxeur: "Club app 1", clubAdversaire: "Club app 2", categorieDemandeur: "Cat app 1", categorieAdversaire: ["Cat app 2"] };
  await test("addDemandeMatch : clubs et catégories de poids pris des fiches, pas de l'app, sans lecture en plus", async () => {
    tables.Boxeurs.find((b) => b.id === BOX_BOB).fields.Poids = 84;
    const parId = { boxeurId: BOX_ALICE, adversaireId: BOX_BOB };
    const parNom = { prenomBoxeur: "Jean", nomBoxeur: "Pierre Dupont", prenomAdversaire: "Karim", nomAdversaire: "Benali" };
    for (const corps of [parId, { ...parId, ...valeursApp }, parNom]) {
      const r = await call("addDemandeMatch", "tok-alice", corps);
      assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
      assert.deepStrictEqual(clubsEtCategories(), ["Club 10", "Club 12", "Seniors - 80-85 kg", "Seniors - 80-85 kg"]);
      // Mon boxeur (find ou select), puis les boxeurs validés : rien d'autre
      const lectures = calls.filter((c) => ["find", "select"].includes(c.op));
      assert.strictEqual(lectures.filter((c) => c.table === "Boxeurs").length, 2);
      assert.ok(lectures.every((c) => ["Boxeurs", "Coach"].includes(c.table)), JSON.stringify(lectures));
    }
  });
  await test("addDemandeMatch : nom de club absent des fiches → valeur de l'app en secours, sinon vide", async () => {
    for (const id of [BOX_ALICE, BOX_BOB]) delete tables.Boxeurs.find((b) => b.id === id).fields["Nom du club (from Liaison vers Club)"];
    const parId = { boxeurId: BOX_ALICE, adversaireId: BOX_BOB };
    assert.strictEqual((await call("addDemandeMatch", "tok-alice", { ...parId, ...valeursApp })).statusCode, 200);
    assert.deepStrictEqual(clubsEtCategories(), ["Club app 1", "Club app 2", "Seniors - 80-85 kg", "Seniors - 80-85 kg"]);
    assert.strictEqual((await call("addDemandeMatch", "tok-alice", parId)).statusCode, 200);
    assert.deepStrictEqual(clubsEtCategories().slice(0, 2), ["", ""]);
  });
  await test("addDemandeMatch : boxeur d'un autre coach → 403", async () => {
    const r = await call("addDemandeMatch", "tok-alice", { boxeurId: BOX_BOB, adversaireId: BOX_ALICE });
    assert.strictEqual(r.statusCode, 403);
    assert.strictEqual(demandeCreee(), null);
  });
  await test("addDemandeMatch : adversaire incompatible, sans coach ou non validé → 403, rien créé", async () => {
    const cas = { "autre tranche": { Poids: 79 }, "sans coach": { Coach: undefined, "Email du coach ": undefined }, "non validé": { "statut validation": undefined }, "même club": { "Liaison vers Club": [CLUB_ALICE] } };
    for (const [nom, champs] of Object.entries(cas)) {
      resetTables();
      tables.Boxeurs.push({ id: ID(22), fields: ficheBoxeur(COACH_BOB, "bob@club.fr", ID(12), "Paul", "Durand", champs) });
      const r = await call("addDemandeMatch", "tok-alice", { boxeurId: BOX_ALICE, adversaireId: ID(22) });
      assert.strictEqual(r.statusCode, 403, nom);
      assert.strictEqual(demandeCreee(), null, nom);
    }
  });
  await test("tout adversaire affiché par getMatchsPossibles est accepté par addDemandeMatch, par ID et par nom", async () => {
    tables.Boxeurs.push({ id: ID(22), fields: ficheBoxeur(COACH_CAROLE, "carole@club.fr", ID(14), "Paul Henri", "De La Cruz", { Poids: 84 }) });
    const { matchs } = (await call("getMatchsPossibles", "tok-alice", {}, {}, { boxeurId: BOX_ALICE })).body;
    assert.deepStrictEqual(matchs.map((m) => m.adversaireId), [BOX_BOB, ID(22)]);
    for (const m of matchs) {
      const [prenomAdversaire, ...reste] = m.adversaireNom.split(" ");
      const noms = { prenomBoxeur: "Jean", nomBoxeur: "Pierre Dupont", prenomAdversaire, nomAdversaire: reste.join(" ") };
      for (const corps of [{ boxeurId: BOX_ALICE, adversaireId: m.adversaireId }, noms]) {
        const r = await call("addDemandeMatch", "tok-alice", corps);
        assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
        assert.deepStrictEqual(demandeCreee()["Boxeur adversaire"], [m.adversaireId]);
        assert.strictEqual(demandeCreee()["Email coach 2"], m.emailCoach2.toLowerCase());
      }
    }
  });

  // --- getMatchsPossibles, calcul à la volée ---
  const matchsDe = (tok, boxeurId) => call("getMatchsPossibles", tok, {}, {}, { boxeurId });
  await test("getMatchsPossibles : format exact, palmarès et « Prénom Nom » de l'adversaire dans les deux sens", async () => {
    tables.Boxeurs[1].fields["Photo du boxeur"] = [{ url: "https://photo/bob" }];
    const r = await matchsDe("tok-alice", BOX_ALICE);
    assert.strictEqual(r.statusCode, 200);
    assert.deepStrictEqual(r.body, { success: true, matchs: [{
      id: BOX_BOB, affichageCombat: "Jean Pierre Dupont VS Karim Benali", adversaireId: BOX_BOB, adversaireNom: "Karim Benali",
      adversaireClub: "Club 12", adversairePhoto: "https://photo/bob", sexe: ["Homme"], categoriePoids: ["Seniors - 80-85 kg"],
      emailCoach2: "Bob@club.fr", palmares: { vic: "3", def: "2", nuls: "1", ko: "0" },
    }] });
    assert.ok(!calls.some((c) => c.table === "Matchs possibles"));
    const [m] = (await matchsDe("tok-bob", BOX_BOB)).body.matchs;
    assert.strictEqual(m.adversaireNom, "Jean Pierre Dupont");
    assert.deepStrictEqual(m.palmares, { vic: "9", def: "8", nuls: "7", ko: "6" });
    assert.strictEqual(m.adversairePhoto, null);
  });
  await test("getMatchsPossibles : boxeur d'un autre coach, inconnu ou non validé → liste vide", async () => {
    for (const id of [BOX_BOB, ID(777)]) {
      const r = await matchsDe("tok-alice", id);
      assert.strictEqual(r.statusCode, 200);
      assert.deepStrictEqual(r.body, { success: true, matchs: [] });
    }
    delete tables.Boxeurs[0].fields["statut validation"];
    assert.deepStrictEqual((await matchsDe("tok-alice", BOX_ALICE)).body, { success: true, matchs: [] });
  });
  await test("getMatchsPossibles : demande « En attente » ou « Accepté » masquée (envoyée ou reçue), « Refusé » non", async () => {
    const alice = { "Prénom de mon boxeur": "Jean", "Nom de mon boxeur": "Pierre Dupont", "Prénom du boxeur adversaire": "Benali", "Nom du boxeur adversaire": "Karim" };
    const bob = { "Prénom de mon boxeur": "Karim", "Nom de mon boxeur": "Benali", "Prénom du boxeur adversaire": "Jean Pierre", "Nom du boxeur adversaire": "Dupont", "Email Coach 1": "bob@club.fr", "Email coach 2": "alice@club.fr" };
    for (const [noms, Statut, attendu] of [[alice, "En attente", 0], [alice, "Accepté", 0], [bob, "En attente", 0], [bob, "Accepté", 0], [alice, "Refusé", 1], [bob, "Refusé", 1]]) {
      resetTables();
      Object.assign(tables.Demandedematch[0].fields, noms, { Statut });
      assert.strictEqual((await matchsDe("tok-alice", BOX_ALICE)).body.matchs.length, attendu, Statut);
    }
  });
  await test("date de naissance : ni renvoyée ni journalisée par getMatchsPossibles et addDemandeMatch", async () => {
    const lignes = [];
    const vrais = { log: console.log, error: console.error, warn: console.warn };
    const capture = (...a) => lignes.push(JSON.stringify(a));
    const appel = async (fn, body, query) => {
      const res = { statusCode: 200, set() {}, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; }, send(b) { this.body = b; return this; } };
      await fns[fn]({ method: "POST", headers: { authorization: "Bearer tok-alice" }, body, query }, res);
      assert.strictEqual(res.statusCode, 200);
      lignes.push(JSON.stringify(res.body));
    };
    calls.length = 0;
    Object.assign(console, { log: capture, error: capture, warn: capture });
    try {
      await appel("getMatchsPossibles", {}, { boxeurId: BOX_ALICE });
      await appel("addDemandeMatch", { boxeurId: BOX_ALICE, adversaireId: BOX_BOB }, {});
    } finally { Object.assign(console, vrais); }
    const tout = lignes.join("\n") + JSON.stringify(calls.filter((c) => ["log", "warn", "axios.post"].includes(c.op)));
    assert.ok(tout.includes(BOX_BOB));
    assert.ok(!tout.includes("2000-05-10") && !/naissance/i.test(tout), tout);
  });

  // --- addDemandeMatch, anciennes versions (ni boxeurId ni adversaireId) ---
  // Ces versions découpent « Prénom Nom » au premier espace : « Jean Pierre Dupont »
  // arrive en prenomBoxeur = "Jean", nomBoxeur = "Pierre Dupont".
  const ancienneApp = {
    prenomBoxeur: "Jean", nomBoxeur: "Pierre Dupont",
    prenomAdversaire: "Benali", nomAdversaire: "Karim",
    emailCoach1: "pirate@x.fr", emailCoach2: "spam@x.fr",
  };
  await test("ancienne app : boxeur et adversaire retrouvés par leur nom → 200, IDs et e-mails résolus", async () => {
    const r = await call("addDemandeMatch", "tok-alice", ancienneApp);
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    const f = demandeCreee();
    assert.deepStrictEqual(f["Mon boxeur"], [BOX_ALICE]);
    assert.deepStrictEqual(f["Boxeur adversaire"], [BOX_BOB]);
    assert.strictEqual(f["Email Coach 1"], "alice@club.fr");
    assert.strictEqual(f["Email coach 2"], "bob@club.fr");
  });
  await test("ancienne app : nom d'un boxeur d'un autre coach → 404, rien créé", async () => {
    const r = await call("addDemandeMatch", "tok-alice", { ...ancienneApp, prenomBoxeur: "Karim", nomBoxeur: "Benali" });
    assert.strictEqual(r.statusCode, 404);
    assert.strictEqual(demandeCreee(), null);
  });
  await test("ancienne app : adversaire inconnu → 403", async () => {
    const r = await call("addDemandeMatch", "tok-alice", { ...ancienneApp, prenomAdversaire: "Inconnu", nomAdversaire: "Total" });
    assert.strictEqual(r.statusCode, 403);
  });
  await test("ancienne app : homonymes chez le coach, tous deux matchés → 409, rien créé", async () => {
    tables.Boxeurs.push({ id: ID(23), fields: ficheBoxeur(COACH_ALICE, "alice@club.fr", CLUB_ALICE, "Jean", "Pierre Dupont") });
    const r = await call("addDemandeMatch", "tok-alice", ancienneApp);
    assert.strictEqual(r.statusCode, 409);
    assert.strictEqual(demandeCreee(), null);
  });
  await test("ancienne app : deux adversaires compatibles de même nom → 409 ; par ID → 200", async () => {
    tables.Boxeurs.push({ id: ID(23), fields: ficheBoxeur(COACH_CAROLE, "carole@club.fr", ID(14), "Karim", "Benali") });
    assert.strictEqual((await call("addDemandeMatch", "tok-alice", ancienneApp)).statusCode, 409);
    assert.strictEqual(demandeCreee(), null);
    const r = await call("addDemandeMatch", "tok-alice", { ...ancienneApp, boxeurId: BOX_ALICE, adversaireId: ID(23) });
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(demandeCreee()["Boxeur adversaire"], [ID(23)]);
  });
  await test("ancienne app : homonyme sans match avec cet adversaire → pas d'ambiguïté, 200", async () => {
    tables.Boxeurs.push({ id: ID(23), fields: ficheBoxeur(COACH_ALICE, "alice@club.fr", CLUB_ALICE, "Jean", "Pierre Dupont", { Poids: 60 }) });
    const r = await call("addDemandeMatch", "tok-alice", ancienneApp);
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(demandeCreee()["Mon boxeur"], [BOX_ALICE]);
  });
  await test("ni IDs ni noms → 400", async () => {
    const r = await call("addDemandeMatch", "tok-alice", {});
    assert.strictEqual(r.statusCode, 400);
  });

  // --- addBoxeurEnAttente ---
  await test("addBoxeurEnAttente : club de la fiche Coach, clubId du client ignoré", async () => {
    const r = await call("addBoxeurEnAttente", "tok-alice", { nom: "X", clubId: CLUB_PIRATE });
    assert.strictEqual(r.statusCode, 200);
    const f = calls.find((c) => c.op === "create").fields;
    assert.deepStrictEqual(f["Liaison vers Club"], [CLUB_ALICE]);
    assert.deepStrictEqual(f["Liaison vers Coach"], [COACH_ALICE]);
  });
  await test("addBoxeurEnAttente : sans fiche Coach → 403, rien créé", async () => {
    const r = await call("addBoxeurEnAttente", "tok-orphan", { nom: "X" });
    assert.strictEqual(r.statusCode, 403);
    assert.ok(!calls.some((c) => c.op === "create"));
  });

  // --- updateBoxeur ---
  await test("updateBoxeur : boxeur d'un autre coach → 403, rien modifié", async () => {
    const r = await call("updateBoxeur", "tok-alice", { boxeurId: BOX_BOB, nom: "Pirate" });
    assert.strictEqual(r.statusCode, 403);
    assert.ok(!calls.some((c) => c.op === "axios.patch"));
  });
  await test("updateBoxeur : son propre boxeur → 200", async () => {
    const r = await call("updateBoxeur", "tok-alice", { boxeurId: BOX_ALICE, nom: "Ok" });
    assert.strictEqual(r.statusCode, 200);
    // Anciennes versions de l'app : sans poids, le poids n'est pas touché
    assert.deepStrictEqual(calls.find((c) => c.op === "axios.patch").body.fields, { "Nom du boxeur": "Ok" });
    assert.deepStrictEqual(r.body, { success: true });
  });
  await test("updateBoxeur : poids enregistré, catégorie calculée renvoyée, sans date de naissance", async () => {
    tables.Boxeurs.find((b) => b.id === BOX_ALICE).fields["Catégorie de poids"] = "Seniors H - +75-81 kg (Moyen)";
    for (const [poids, enregistre, categoriePoids] of [["84,9", 84.9, "Seniors - 80-85 kg"], ["85.0", 85, "Seniors - 85-90 kg"], [79.9, 79.9, "Seniors - 75-80 kg"]]) {
      const r = await call("updateBoxeur", "tok-alice", { boxeurId: BOX_ALICE, poids });
      assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
      assert.deepStrictEqual(r.body, { success: true, poids: enregistre, categoriePoids });
      assert.deepStrictEqual(calls.find((c) => c.op === "axios.patch").body.fields, { Poids: enregistre });
      assert.ok(!/2000-05-10|naissance/i.test(JSON.stringify(calls.filter((c) => ["log", "warn", "axios.patch"].includes(c.op)))));
    }
  });
  await test("updateBoxeur : la réponse suit le poids réellement enregistré par Airtable (arrondi compris)", async () => {
    reponsePatch = { fields: { Poids: 85, "Date de naissance": "2000-05-10" } };
    try {
      const r = await call("updateBoxeur", "tok-alice", { boxeurId: BOX_ALICE, poids: 84.9 });
      assert.deepStrictEqual(r.body, { success: true, poids: 85, categoriePoids: "Seniors - 85-90 kg" });
    } finally { reponsePatch = {}; }
  });
  await test("updateBoxeur : poids invalide → 400 en français, rien enregistré (ni nom, ni photo)", async () => {
    for (const poids of ["", null, "abc", 29.9, 200.1, "80,55", -80, [80]]) {
      const r = await call("updateBoxeur", "tok-alice", { boxeurId: BOX_ALICE, nom: "Ok", photoBoxeurBase64: "/9j/4AAQ", poids });
      assert.strictEqual(r.statusCode, 400, JSON.stringify(poids));
      assert.strictEqual(r.body.code, "POIDS_INVALIDE");
      assert.ok(r.body.error.includes("entre 30 et 200 kg"));
      assert.ok(!calls.some((c) => c.op === "axios.patch" || c.op.startsWith("storage.")), JSON.stringify(poids));
    }
  });
  await test("updateBoxeur : poids du boxeur d'un autre coach → 403 ; fiche en attente → 404 ; rien modifié", async () => {
    for (const [boxeurId, statut] of [[BOX_BOB, 403], [ATTENTE_ALICE, 404]]) {
      const r = await call("updateBoxeur", "tok-alice", { boxeurId, poids: 80 });
      assert.strictEqual(r.statusCode, statut);
      assert.ok(!calls.some((c) => c.op === "axios.patch"));
    }
  });
  await test("changement de poids → adversaires recalculés dès l'appel suivant", async () => {
    const adversairesAlice = async () => (await call("getMatchsPossibles", "tok-alice", {}, {}, { boxeurId: BOX_ALICE })).body.matchs.map((m) => m.adversaireId);
    assert.deepStrictEqual(await adversairesAlice(), [BOX_BOB]);
    tables.Boxeurs.find((b) => b.id === BOX_ALICE).fields.Poids = 86;
    assert.deepStrictEqual(await adversairesAlice(), []);
    tables.Boxeurs.find((b) => b.id === BOX_ALICE).fields.Poids = 84.9;
    assert.deepStrictEqual(await adversairesAlice(), [BOX_BOB]);
  });

  // --- deleteCoachAccount ---
  await test("deleteCoachAccount : supprime la fiche du jeton, pas celle de Firestore (Bob)", async () => {
    const r = await call("deleteCoachAccount", "tok-alice");
    assert.strictEqual(r.statusCode, 200);
    const destroyed = calls.filter((c) => c.op === "destroy").map((c) => c.id);
    assert.deepStrictEqual(destroyed.sort(), [ATTENTE_ALICE, COACH_ALICE].sort());
  });
  await test("deleteCoachAccount : sans fiche Airtable → compte Firebase supprimé quand même", async () => {
    const r = await call("deleteCoachAccount", "tok-orphan");
    assert.strictEqual(r.statusCode, 200);
    assert.ok(calls.some((c) => c.op === "deleteUser" && c.uid === "uidOrphan"));
    assert.ok(!calls.some((c) => c.op === "destroy"));
  });

  // --- Repli par uid (e-mail divergent entre Firebase Auth et Airtable) ---
  // La fiche est cherchée par son « Firebase UID », jamais par
  // coaches/{uid}.airtableRecordId (seulement comparé, pour avertissement).
  const logue = (evenement) => calls.some((c) => c.op === "log" && c.a[1] && c.a[1].event === evenement);
  const averti = (evenement) => calls.find((c) => c.op === "warn" && c.a[1] && c.a[1].event === evenement);
  const journaux = () => JSON.stringify(calls.filter((c) => c.op === "log" || c.op === "warn"));
  const ficheAbsente = (r) => {
    assert.strictEqual(r.statusCode, 403, JSON.stringify(r.body));
    assert.strictEqual(r.body.code, "FICHE_COACH_ABSENTE");
    assert.strictEqual(r.body.error, "Votre inscription n'est pas terminée. Contactez-nous pour la finaliser.");
  };
  await test("repli : e-mail Auth changé, fiche trouvée par Firebase UID → 200 + log, sans e-mail", async () => {
    firestoreDocs["coaches/uidAlice"] = { email: "alice@club.fr", airtableRecordId: COACH_ALICE };
    const r = await call("addBoxeurEnAttente", "tok-alice-nouvelle", { nom: "X" });
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(calls.find((c) => c.op === "create").fields["Liaison vers Coach"], [COACH_ALICE]);
    // Recherche par formule sur le Firebase UID, toute la fiche lue, aucun find()
    const parUid = calls.find((c) => c.op === "select" && c.table === "Coach" && /\{Firebase UID\}/.test(c.opts.filterByFormula || ""));
    assert.ok(parUid, "recherche par Firebase UID absente");
    assert.strictEqual(parUid.opts.filterByFormula, '{Firebase UID} = "uidAlice"');
    assert.strictEqual(parUid.opts.fields, undefined);
    assert.ok(!calls.some((c) => c.op === "find" && c.table === "Coach"));
    assert.ok(logue("COACH_EMAIL_DIVERGENT"));
    assert.ok(!averti("COACH_AIRTABLE_ID_DIVERGENT"), "airtableRecordId identique : pas d'avertissement");
    assert.ok(!journaux().includes("@"), journaux());
    assert.ok(!journaux().includes("uidAlice"), "uid complet journalisé");
  });
  await test("repli : l'e-mail utilisé ensuite est celui de la fiche (Bob répond à sa demande)", async () => {
    firestoreDocs["coaches/uidBob"] = { airtableRecordId: COACH_BOB };
    const r = await call("updateDemandeMatch", "tok-bob-nouveau", { demandeId: DEMANDE, statut: "Accepté" });
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
  });
  await test("repli : aucune fiche pour l'e-mail ni pour l'uid → 403 FICHE_COACH_ABSENTE (pas 500)", async () => {
    // Document piégé par défaut : airtableRecordId = fiche de Bob, ignoré
    const r = await call("addBoxeurEnAttente", "tok-orphan", { nom: "X" });
    ficheAbsente(r);
    assert.ok(!calls.some((c) => c.op === "create"));
    assert.ok(!calls.some((c) => c.op === "find" && c.table === "Coach"));
  });
  await test("repli : fiche sans Firebase UID → 403 FICHE_COACH_ABSENTE", async () => {
    delete tables.Coach[0].fields["Firebase UID"];
    firestoreDocs["coaches/uidAlice"] = { airtableRecordId: COACH_ALICE };
    ficheAbsente(await call("addBoxeurEnAttente", "tok-alice-nouvelle", { nom: "X" }));
  });
  await test("repli : Firebase UID proche mais différent (casse, espace) → refusé par le contrôle exact", async () => {
    tables.Coach[0].fields["Firebase UID"] = "uidalice";
    ficheAbsente(await call("addBoxeurEnAttente", "tok-alice-nouvelle", { nom: "X" }));
    tables.Coach[0].fields["Firebase UID"] = "uidAlice ";
    ficheAbsente(await call("addBoxeurEnAttente", "tok-alice-nouvelle", { nom: "X" }));
  });
  await test("repli : plusieurs fiches pour le même Firebase UID → 403 + COACH_FICHES_MULTIPLES, sans e-mail", async () => {
    tables.Coach.push({ id: ID(3), fields: { Email: "alice.double@club.fr", "Firebase UID": "uidAlice", Club: [ID(15)] } });
    const r = await call("addBoxeurEnAttente", "tok-alice-nouvelle", { nom: "X" });
    ficheAbsente(r);
    const log = calls.find((c) => c.op === "log" && c.a[1] && c.a[1].event === "COACH_FICHES_MULTIPLES");
    assert.ok(log, "COACH_FICHES_MULTIPLES absent");
    assert.strictEqual(log.a[1].critere, "uid");
    assert.deepStrictEqual(log.a[1].ids.sort(), [COACH_ALICE, ID(3)].sort());
    assert.ok(!calls.some((c) => c.op === "create"));
    assert.ok(!journaux().includes("@") && !journaux().includes("uidAlice"), journaux());
  });
  await test("repli : airtableRecordId absent ou d'une autre fiche → fiche trouvée par l'uid, avertissement, Firestore intact", async () => {
    firestoreDocs["coaches/uidAlice"] = { email: "alice@club.fr" };
    assert.strictEqual((await call("addBoxeurEnAttente", "tok-alice-nouvelle", { nom: "X" })).statusCode, 200);
    assert.strictEqual(averti("COACH_AIRTABLE_ID_DIVERGENT").a[1].etat, "ID_ABSENT");
    cacheFicheCoach.vider(); // sinon la fiche du premier appel est servie par le cache
    firestoreDocs["coaches/uidAlice"] = { airtableRecordId: ID(555) };
    assert.strictEqual((await call("addBoxeurEnAttente", "tok-alice-nouvelle", { nom: "X" })).statusCode, 200);
    const avert = averti("COACH_AIRTABLE_ID_DIVERGENT").a[1];
    assert.deepStrictEqual(avert, { event: "COACH_AIRTABLE_ID_DIVERGENT", uid: "uidAli", ficheId: COACH_ALICE, etat: "AUTRE_FICHE" });
    assert.ok(!calls.some((c) => (c.op === "fs.update" || c.op === "fs.set") && c.p === "coaches/uidAlice"));
  });
  await test("repli : coaches/{uid} illisible → fiche acceptée quand même, avertissement", async () => {
    // Le document Firestore du coach n'est relu que pour la comparaison
    const docOrig = mocks["firebase-admin"].firestore;
    firestoreDocs["coaches/uidAlice"] = { airtableRecordId: COACH_ALICE };
    const r = await (async () => {
      const fsMock = docOrig();
      mocks["firebase-admin"].firestore = Object.assign(() => ({
        ...fsMock,
        doc: (p) => (p === "coaches/uidAlice" ? { path: p, get: async () => { throw new Error("Firestore indisponible"); } } : fsMock.doc(p)),
      }), docOrig);
      try { return await call("addBoxeurEnAttente", "tok-alice-nouvelle", { nom: "X" }); }
      finally { mocks["firebase-admin"].firestore = docOrig; }
    })();
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    assert.ok(averti("COACH_AIRTABLE_ID_NON_COMPARE"));
  });
  await test("repli : airtableRecordId mort dans Firestore (15/12, 19:34) → 403 FICHE_COACH_ABSENTE, plus de 500", async () => {
    // Compte connecté, fiche Coach supprimée d'Airtable, coaches/{uid} resté en place.
    // Airtable répondrait 403 à un find() sur cet identifiant : il ne doit plus être appelé.
    airtable403SiAbsente = true;
    firestoreDocs["coaches/uidOrphan"] = { email: "orphan@club.fr", airtableRecordId: ID(777), clubId: CLUB_LIBRE };
    for (const fn of ["getDashboardStats", "getEvenements", "getNotifications"]) {
      const r = await call(fn, "tok-orphan");
      ficheAbsente(r);
      assert.ok(!calls.some((c) => c.op === "find" && c.table === "Coach"), `${fn} : find() sur la fiche morte`);
    }
  });
  await test("FICHE_COACH_ABSENTE : avertissement avec uid tronqué et nom de la fonction, sans e-mail", async () => {
    // En production, Cloud Functions pose FUNCTION_TARGET (nom de la fonction exportée)
    const avant = process.env.FUNCTION_TARGET;
    try {
      for (const fn of ["getDashboardStats", "addBoxeurEnAttente"]) {
        process.env.FUNCTION_TARGET = fn;
        ficheAbsente(await call(fn, "tok-orphan", { nom: "X" }));
        const avert = calls.filter((c) => c.op === "warn" && c.a[1] && c.a[1].event === "FICHE_COACH_ABSENTE");
        assert.strictEqual(avert.length, 1, `${fn} : ${avert.length} avertissement(s)`);
        assert.deepStrictEqual(avert[0].a[1], { event: "FICHE_COACH_ABSENTE", uid: "uidOrp", fonction: fn });
        const texte = JSON.stringify(avert[0].a);
        assert.ok(!texte.includes("@") && !texte.includes("uidOrphan"), texte);
      }
      delete process.env.FUNCTION_TARGET;
      await call("getDashboardStats", "tok-orphan");
      assert.strictEqual(averti("FICHE_COACH_ABSENTE").a[1].fonction, "inconnue");
    } finally {
      if (avant === undefined) delete process.env.FUNCTION_TARGET; else process.env.FUNCTION_TARGET = avant;
    }
  });
  await test("FICHE_COACH_ABSENTE : pas d'avertissement quand la fiche est facultative (deleteCoachAccount) ou trouvée", async () => {
    await call("deleteCoachAccount", "tok-orphan");
    assert.ok(!averti("FICHE_COACH_ABSENTE"));
    await call("addBoxeurEnAttente", "tok-alice", { nom: "X" });
    assert.ok(!averti("FICHE_COACH_ABSENTE"));
  });
  await test("deleteCoachAccount : airtableRecordId mort, fiche déjà supprimée → 200, compte Auth et coaches/ supprimés", async () => {
    airtable403SiAbsente = true;
    firestoreDocs["coaches/uidOrphan"] = { email: "orphan@club.fr", airtableRecordId: ID(777) };
    const r = await call("deleteCoachAccount", "tok-orphan");
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    assert.ok(calls.some((c) => c.op === "deleteUser" && c.uid === "uidOrphan"));
    assert.ok(calls.some((c) => c.op === "fs.delete" && c.p === "coaches/uidOrphan"));
    assert.ok(!calls.some((c) => c.op === "destroy"));
    assert.ok(!calls.some((c) => c.op === "find" && c.table === "Coach"));
  });
  for (const statut of [403, 404]) {
    await test(`deleteCoachAccount : fiche disparue au moment de la supprimer (${statut}) → 200, compte supprimé quand même`, async () => {
      firestoreDocs["coaches/uidAlice"] = { airtableRecordId: COACH_ALICE };
      echecDestroy = statut;
      const r = await call("deleteCoachAccount", "tok-alice-nouvelle");
      assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
      assert.ok(calls.some((c) => c.op === "deleteUser" && c.uid === "uidAlice"));
      assert.ok(calls.some((c) => c.op === "fs.delete" && c.p === "coaches/uidAlice"));
    });
  }
  await test("syncCoachToAirtableV2 : échec Airtable journalisé avec statut et type seulement", async () => {
    echecAxiosPost = { status: 422, data: { error: { type: "INVALID_VALUE_FOR_COLUMN", message: 'Valeur "06 11 22 33 44" refusée pour alice@club.fr' } } };
    await fns.syncCoachToAirtableV2({
      params: { coachId: "uidAlice" },
      data: { data: () => ({ email: "alice@club.fr", firstName: "Alice", telephone: "06 11 22 33 44", clubId: CLUB_ALICE }) },
    });
    const log = calls.find((c) => c.op === "log" && c.a[1] && c.a[1].event === "AIRTABLE_SYNC_FAILED");
    assert.ok(log, "AIRTABLE_SYNC_FAILED absent");
    assert.deepStrictEqual(log.a[1], { event: "AIRTABLE_SYNC_FAILED", coachId: "uidAli", clubId: CLUB_ALICE, statut: 422, type: "INVALID_VALUE_FOR_COLUMN" });
    const texte = JSON.stringify(log.a);
    assert.ok(!texte.includes("@") && !texte.includes("06 11") && !texte.includes("uidAlice"), texte);
  });
  await test("journaux : plus d'e-mail en clair dans getEvenements, getMatchsPossibles ni changerEmailCoach", async () => {
    const lignes = [];
    const vraiLog = consoleLog;
    const capture = (...a) => lignes.push(a.join(" "));
    // logger.info est muet dans les doublures : capturé le temps du test
    const loggerMock = mocks["firebase-functions"].logger;
    const vraiInfo = loggerMock.info;
    const infos = [];
    loggerMock.info = (...a) => infos.push(a);
    process.env.CHANGEMENT_EMAIL_OUVERT = "1"; // fonction fermée en production
    // call() coupe console.log pendant l'appel : appel capturé à la place
    const appel = async (fn, tok, body, query) => {
      const res = { statusCode: 200, body: null, set() {}, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; }, send(b) { this.body = b; return this; } };
      calls.length = 0;
      console.log = capture;
      try { await fns[fn]({ method: fn === "getMatchsPossibles" ? "GET" : "POST", headers: { authorization: `Bearer ${tok}` }, body: body || {}, query: query || {} }, res); }
      finally { console.log = vraiLog; }
      return res;
    };
    let changement;
    try {
      await appel("getEvenements", "tok-alice");
      await appel("getMatchsPossibles", "tok-alice", {}, { boxeurId: BOX_ALICE });
      changement = await appel("changerEmailCoach", "tok-alice-recent", { nouvelEmail: "alice2@club.fr" });
    } finally { loggerMock.info = vraiInfo; }
    assert.strictEqual(changement.statusCode, 200, JSON.stringify(changement.body));
    const info = infos.find((a) => a[1] && a[1].event === "COACH_EMAIL_CHANGE");
    assert.deepStrictEqual(info[1], { event: "COACH_EMAIL_CHANGE", uid: "uidAli", domaineAncien: "club.fr", domaineNouveau: "club.fr" });
    const tout = lignes.join("\n") + JSON.stringify(infos) + journaux();
    assert.ok(lignes.some((l) => l.includes("combats trouvés (coach uidAli…)")), lignes.join("\n"));
    assert.ok(lignes.some((l) => l.includes("Recherche matchs") && l.includes("uidAli…")), lignes.join("\n"));
    assert.ok(!tout.includes("@club.fr"), tout);
  });

  // --- getBoxeurs ---
  const idsRenvoyes = (r) => r.body.boxeurs.map((b) => b.id).sort();
  await test("getBoxeurs : seulement les boxeurs liés à la fiche du coach (préfiltre FIND ignoré)", async () => {
    tables["Boxeurs en attente"].push({ id: ID(61), fields: { "Liaison vers Coach": [COACH_BOB] } });
    const r = await call("getBoxeurs", "tok-alice");
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(idsRenvoyes(r), [BOX_ALICE, ATTENTE_ALICE].sort());
  });
  const ANCIENNE_CATEGORIE = "Seniors H - +75-81 kg (Moyen)";
  const fichesDe = async (idAttendu) => {
    const r = await call("getBoxeurs", "tok-alice");
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    return r.body.boxeurs.find((b) => b.id === idAttendu);
  };
  await test("getBoxeurs : catégorie de poids calculée, pas le texte périmé d'Airtable, rien d'écrit", async () => {
    const { fields } = tables.Boxeurs.find((b) => b.id === BOX_ALICE);
    fields["Catégorie de poids"] = ANCIENNE_CATEGORIE;
    assert.strictEqual((await fichesDe(BOX_ALICE)).categoriePoids, "Seniors - 80-85 kg");
    fields.Poids = 91;
    assert.strictEqual((await fichesDe(BOX_ALICE)).categoriePoids, "Seniors - 90 kg et plus");
    assert.strictEqual(fields["Catégorie de poids"], ANCIENNE_CATEGORIE);
    assert.deepStrictEqual(calls.filter((c) => ["create", "update", "destroy", "axios.post", "axios.patch"].includes(c.op)), []);
  });
  await test("getBoxeurs : date de naissance, sexe ou poids manquant → ancienne catégorie gardée", async () => {
    for (const champ of ["Date de naissance", "Sexe", "Poids"]) {
      resetTables();
      const { fields } = tables.Boxeurs.find((b) => b.id === BOX_ALICE);
      delete fields[champ];
      assert.strictEqual((await fichesDe(BOX_ALICE)).categoriePoids, "", champ);
      fields["Catégorie de poids"] = ANCIENNE_CATEGORIE;
      assert.strictEqual((await fichesDe(BOX_ALICE)).categoriePoids, ANCIENNE_CATEGORIE, champ);
    }
  });
  await test("getBoxeurs : date de naissance jamais renvoyée, sauf fiche refusée (formulaire de renvoi)", async () => {
    assert.ok(!JSON.stringify(await fichesDe(BOX_ALICE)).includes("2000-05-10"));
    const { fields } = tables["Boxeurs en attente"].find((b) => b.id === ATTENTE_ALICE);
    Object.assign(fields, { Sexe: "Homme", "Date de naissance": "2000-05-10", Poids: 81, "Catégorie de poids": ANCIENNE_CATEGORIE });
    const enAttente = await fichesDe(ATTENTE_ALICE);
    assert.strictEqual(enAttente.categoriePoids, "Seniors - 80-85 kg");
    assert.ok(!JSON.stringify(enAttente).includes("2000-05-10"));
    // Refusée : l'app renvoie ces deux valeurs telles quelles à resoumettreBoxeur
    fields["Statut de validation"] = "Refusé";
    const refusee = await fichesDe(ATTENTE_ALICE);
    assert.strictEqual(refusee.categoriePoids, ANCIENNE_CATEGORIE);
    assert.strictEqual(refusee.dateNaissance, "2000-05-10");
  });
  await test("getBoxeurs : document Firestore piégé ignoré, sans fiche → 403", async () => {
    assert.strictEqual((await call("getBoxeurs", "tok-orphan")).statusCode, 403);
  });
  await test("getBoxeurs : e-mail divergent → boxeurs retrouvés par le repli", async () => {
    firestoreDocs["coaches/uidAlice"] = { airtableRecordId: COACH_ALICE };
    const r = await call("getBoxeurs", "tok-alice-nouvelle");
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(idsRenvoyes(r), [BOX_ALICE, ATTENTE_ALICE].sort());
  });

  // --- retrouverEmailOublie ---
  await test("retrouverEmailOublie : renvoie l'e-mail Auth masqué, rien d'autre", async () => {
    firestoreDocs["coaches/uidAlice"] = { firstName: "Alice", telephone: "0600000000", email: "ancienne@club.fr" };
    const r = await call("retrouverEmailOublie", null, { prenom: " Alice ", telephone: "0600000000" });
    assert.deepStrictEqual(r.body, { success: true, trouve: true, emailMasque: "ali**@club.fr" });
  });
  await test("retrouverEmailOublie : aucune correspondance → trouve: false", async () => {
    const r = await call("retrouverEmailOublie", null, { prenom: "Alice", telephone: "0699999999" });
    assert.deepStrictEqual(r.body, { success: true, trouve: false });
  });
  await test("retrouverEmailOublie : champ manquant → 400", async () => {
    assert.strictEqual((await call("retrouverEmailOublie", null, { prenom: "Alice" })).statusCode, 400);
  });

  // --- changerEmailCoach ---
  const opsChangement = () => calls.filter((c) => ["updateUser", "fs.update", "update"].includes(c.op));
  await test("changerEmailCoach : connexion trop ancienne → 401, rien modifié", async () => {
    process.env.CHANGEMENT_EMAIL_OUVERT = "1"; // fonction fermée en production
    const r = await call("changerEmailCoach", "tok-alice", { nouvelEmail: "alice2@club.fr" });
    assert.strictEqual(r.statusCode, 401);
    assert.strictEqual(r.body.code, "REAUTH_REQUISE");
    assert.deepStrictEqual(opsChangement(), []);
  });
  await test("changerEmailCoach : Auth, Firestore et Airtable mis à jour", async () => {
    process.env.CHANGEMENT_EMAIL_OUVERT = "1"; // fonction fermée en production
    firestoreDocs["coaches/uidAlice"] = { email: "alice@club.fr", airtableRecordId: COACH_ALICE };
    const r = await call("changerEmailCoach", "tok-alice-recent", { nouvelEmail: " Alice2@Club.fr " });
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.reconnexionRequise, true);
    assert.ok(calls.some((c) => c.op === "updateUser" && c.props.email === "alice2@club.fr"));
    assert.ok(calls.some((c) => c.op === "fs.update" && c.p === "coaches/uidAlice" && c.v.email === "alice2@club.fr"));
    assert.ok(calls.some((c) => c.op === "update" && c.table === "Coach" && c.id === COACH_ALICE && c.fields.Email === "alice2@club.fr"));
  });
  await test("changerEmailCoach : adresse d'un autre compte → 409, rien modifié", async () => {
    process.env.CHANGEMENT_EMAIL_OUVERT = "1"; // fonction fermée en production
    const r = await call("changerEmailCoach", "tok-alice-recent", { nouvelEmail: "bob@club.fr" });
    assert.strictEqual(r.statusCode, 409);
    assert.deepStrictEqual(opsChangement(), []);
  });
  await test("changerEmailCoach : adresse invalide → 400", async () => {
    process.env.CHANGEMENT_EMAIL_OUVERT = "1"; // fonction fermée en production
    assert.strictEqual((await call("changerEmailCoach", "tok-alice-recent", { nouvelEmail: 'x"@y' })).statusCode, 400);
  });
  await test("changerEmailCoach : échec Airtable → ancienne adresse remise dans Auth et Firestore", async () => {
    process.env.CHANGEMENT_EMAIL_OUVERT = "1"; // fonction fermée en production
    firestoreDocs["coaches/uidAlice"] = { email: "alice@club.fr", airtableRecordId: COACH_ALICE };
    echecUpdateAirtable = true;
    const r = await call("changerEmailCoach", "tok-alice-recent", { nouvelEmail: "alice2@club.fr" });
    assert.strictEqual(r.statusCode, 502);
    assert.strictEqual(authUsers.uidAlice.email, "alice@club.fr");
    assert.strictEqual(authUsers.uidAlice.emailVerified, true);
    const ecrituresFs = calls.filter((c) => c.op === "fs.update").map((c) => c.v.email);
    assert.deepStrictEqual(ecrituresFs, ["alice2@club.fr", "alice@club.fr"]);
  });
  await test("changerEmailCoach : même adresse → resynchronise Firestore et Airtable sans toucher à Auth", async () => {
    process.env.CHANGEMENT_EMAIL_OUVERT = "1"; // fonction fermée en production
    firestoreDocs["coaches/uidAlice"] = { email: "vieille@club.fr", airtableRecordId: COACH_ALICE };
    tables.Coach[0].fields.Email = "vieille@club.fr";
    const r = await call("changerEmailCoach", "tok-alice-recent", { nouvelEmail: "alice@club.fr" });
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.reconnexionRequise, false);
    assert.ok(!calls.some((c) => c.op === "updateUser"));
    assert.ok(calls.some((c) => c.op === "update" && c.id === COACH_ALICE && c.fields.Email === "alice@club.fr"));
  });
  await test("changerEmailCoach : coach sans fiche Airtable → Auth et Firestore seulement", async () => {
    process.env.CHANGEMENT_EMAIL_OUVERT = "1"; // fonction fermée en production
    firestoreDocs["coaches/uidOrphan"] = { email: "orphan@club.fr" };
    const r = await call("changerEmailCoach", "tok-orphan-recent", { nouvelEmail: "orphan2@club.fr" });
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    assert.ok(!calls.some((c) => c.op === "update"));
  });

  // ===== Lot 0 : e-mail vérifié =====
  const refusNonVerifie = (r) => {
    assert.strictEqual(r.statusCode, 403, JSON.stringify(r.body));
    assert.strictEqual(r.body.code, "EMAIL_NON_VERIFIE");
  };
  const ecritures = () => calls.filter((c) => ["create", "update", "destroy", "axios.post", "axios.patch", "axios.delete", "fs.update", "fs.delete", "tx.set", "updateUser", "deleteUser"].includes(c.op));

  // --- authentifierCoach ---
  await test("e-mail non vérifié, adresse d'une fiche Coach sans compte Firebase → 403 sur toutes les fonctions", async () => {
    const appels = [
      ["getBoxeurs", {}],
      ["addBoxeurEnAttente", { nom: "X" }],
      ["updateBoxeur", { boxeurId: BOX_CAROLE, nom: "X" }],
      ["addDemandeMatch", { boxeurId: BOX_CAROLE, adversaireId: BOX_BOB }],
      ["updateDemandeMatch", { demandeId: DEMANDE, statut: "Accepté" }],
      ["submitResultatCombat", { resultatId: RESULTAT, role: "A", gagnant: "monBoxeur" }],
    ];
    for (const [fn, body] of appels) {
      const r = await call(fn, "tok-carole", body);
      assert.strictEqual(r.statusCode, 403, `${fn}: ${JSON.stringify(r.body)}`);
      assert.strictEqual(r.body.code, "EMAIL_NON_VERIFIE", fn);
      assert.deepStrictEqual(ecritures(), [], fn);
    }
  });
  await test("jeton émis avant la vérification, compte vérifié depuis → accepté (relecture Auth)", async () => {
    const r = await call("getBoxeurs", "tok-alice-perime");
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    assert.ok(calls.some((c) => c.op === "getUser" && c.uid === "uidAlice"));
  });
  await test("jeton déjà marqué vérifié → aucune relecture Auth", async () => {
    const r = await call("getBoxeurs", "tok-alice");
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    assert.ok(!calls.some((c) => c.op === "getUser"));
  });
  await test("jeton périmé dont l'adresse n'est pas celle, vérifiée, du compte → 403", async () => {
    refusNonVerifie(await call("getBoxeurs", "tok-alice-perime-autre"));
  });
  await test("jeton non vérifié, compte Auth introuvable → 403", async () => {
    refusNonVerifie(await call("getBoxeurs", "tok-fantome"));
  });
  await test("relecture Auth impossible → 500, rien écrit", async () => {
    echecGetUser = true;
    const r = await call("addBoxeurEnAttente", "tok-alice-perime", { nom: "X" });
    assert.strictEqual(r.statusCode, 500);
    assert.deepStrictEqual(ecritures(), []);
  });

  // --- Fonctions qui vérifient elles-mêmes le jeton ---
  await test("fonctions à vérification propre : e-mail non vérifié → 403, rien écrit", async () => {
    firestoreDocs["coaches/uidCarole"] = { email: "carole@club.fr", airtableRecordId: COACH_CAROLE, clubId: ID(14) };
    const fonctions = [
      "getCoachProfile", "resoumettreBoxeur", "addEvenement", "getEvenements", "getMatchsPossibles",
      "getDemandesMatch", "getNotifications", "markNotificationsSeen", "getCombatsATraiter",
      "getDashboardStats", "getHistoriqueCombats", "checkConflitBoxeur",
    ];
    for (const fn of fonctions) {
      const r = await call(fn, "tok-carole", { boxeurId: ATTENTE_ALICE, titre: "Gala", "Nom événement": "Gala" });
      assert.strictEqual(r.statusCode, 403, `${fn}: ${JSON.stringify(r.body)}`);
      assert.strictEqual(r.body.code, "EMAIL_NON_VERIFIE", fn);
      assert.deepStrictEqual(ecritures(), [], fn);
    }
  });

  // --- registerCoach ---
  const inscription = { firstName: "N", telephone: "0600000001", numeroLicence: "123", clubId: CLUB_LIBRE };
  const libererClub = (uid) => {
    firestoreDocs[`coaches/${uid}`] = null;
    firestoreDocs[`clubClaims/${CLUB_LIBRE}`] = null;
  };
  await test("registerCoach : e-mail non vérifié → 403, ni verrou ni profil créé", async () => {
    libererClub("uidCarole");
    refusNonVerifie(await call("registerCoach", "tok-carole", inscription));
    assert.deepStrictEqual(ecritures(), []);
  });
  await test("registerCoach : code validé mais jeton non rafraîchi (app 1.0.5) → 200", async () => {
    libererClub("uidNouveau");
    const r = await call("registerCoach", "tok-nouveau", inscription);
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    assert.ok(calls.some((c) => c.op === "tx.set" && c.p === "coaches/uidNouveau"));
    assert.ok(calls.some((c) => c.op === "tx.set" && c.p === `clubClaims/${CLUB_LIBRE}`));
  });
  await test("registerCoach : code jamais validé (compte Auth non vérifié) → 403", async () => {
    libererClub("uidNouveau");
    authUsers.uidNouveau.emailVerified = false;
    refusNonVerifie(await call("registerCoach", "tok-nouveau", inscription));
    assert.deepStrictEqual(ecritures(), []);
  });

  // --- addEvenement ---
  const evenement = { "Nom événement": "Gala", "Date et heure": "2027-01-10T19:00:00Z" };
  const evenementCree = () => calls.find((c) => c.op === "create" && c.table === "Événements");
  await test("addEvenement : compte vérifié sans profil coach → 403, rien publié", async () => {
    firestoreDocs["coaches/uidOrphan"] = null;
    const r = await call("addEvenement", "tok-orphan", evenement);
    assert.strictEqual(r.statusCode, 403, JSON.stringify(r.body));
    assert.strictEqual(r.body.code, "COACH_NON_INSCRIT");
    assert.strictEqual(evenementCree(), undefined);
  });
  const avertiEvt = (evt) => calls.find((c) => c.op === "warn" && c.a[1] && c.a[1].event === evt);
  await test("addEvenement : coach inscrit et vérifié → 200, club tiré de sa fiche Coach, clubId du client ignoré", async () => {
    firestoreDocs["coaches/uidAlice"] = { email: "alice@club.fr", clubId: CLUB_ALICE };
    const r = await call("addEvenement", "tok-alice", { ...evenement, clubId: CLUB_PIRATE });
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(evenementCree().fields["Club organisateur"], [CLUB_ALICE]);
    assert.ok(!avertiEvt("COACH_CLUB_DIVERGENT"), "même club : pas d'avertissement");
  });
  await test("addEvenement : club de la fiche Coach même si coaches/{uid}.clubId diffère (avertissement)", async () => {
    firestoreDocs["coaches/uidAlice"] = { email: "alice@club.fr", clubId: CLUB_PIRATE };
    const r = await call("addEvenement", "tok-alice", evenement);
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(evenementCree().fields["Club organisateur"], [CLUB_ALICE]);
    const avert = avertiEvt("COACH_CLUB_DIVERGENT").a[1];
    assert.deepStrictEqual(avert, { event: "COACH_CLUB_DIVERGENT", uid: "uidAli", clubFiche: CLUB_ALICE, clubFirestore: CLUB_PIRATE });
  });
  await test("addEvenement : fiche Coach sans club → événement créé sans club organisateur", async () => {
    firestoreDocs["coaches/uidAlice"] = { email: "alice@club.fr", clubId: CLUB_ALICE };
    tables.Coach[0].fields.Club = [];
    const r = await call("addEvenement", "tok-alice", evenement);
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    assert.strictEqual(evenementCree().fields["Club organisateur"], undefined);
  });
  await test("addEvenement : coaches/{uid} présent mais aucune fiche Coach → 403 FICHE_COACH_ABSENTE, rien publié", async () => {
    firestoreDocs["coaches/uidOrphan"] = { email: "orphan@club.fr", clubId: CLUB_LIBRE };
    const r = await call("addEvenement", "tok-orphan", evenement);
    assert.strictEqual(r.statusCode, 403, JSON.stringify(r.body));
    assert.strictEqual(r.body.code, "FICHE_COACH_ABSENTE");
    assert.strictEqual(evenementCree(), undefined);
    assert.strictEqual(avertiEvt("FICHE_COACH_ABSENTE").a[1].uid, "uidOrp");
  });
  await test("addEvenement : profil coach mais e-mail non vérifié → 403, rien publié", async () => {
    firestoreDocs["coaches/uidCarole"] = { email: "carole@club.fr", clubId: ID(14) };
    refusNonVerifie(await call("addEvenement", "tok-carole", evenement));
    assert.strictEqual(evenementCree(), undefined);
  });

  // --- deleteCoachAccount ---
  await test("deleteCoachAccount : e-mail non vérifié → compte Auth et Firestore supprimés, rien dans Airtable", async () => {
    firestoreDocs["coaches/uidCarole"] = { email: "carole@club.fr" };
    const r = await call("deleteCoachAccount", "tok-carole");
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    assert.ok(calls.some((c) => c.op === "deleteUser" && c.uid === "uidCarole"));
    assert.ok(calls.some((c) => c.op === "fs.delete" && c.p === "coaches/uidCarole"));
    assert.ok(!calls.some((c) => c.op === "destroy"), "aucune fiche Airtable ne doit être supprimée");
  });

  // --- changerEmailCoach fermé ---
  await test("changerEmailCoach : fermé par défaut → 403 avec le message de contact, rien modifié", async () => {
    firestoreDocs["coaches/uidAlice"] = { email: "alice@club.fr", airtableRecordId: COACH_ALICE };
    const r = await call("changerEmailCoach", "tok-alice-recent", { nouvelEmail: "alice2@club.fr" });
    assert.strictEqual(r.statusCode, 403, JSON.stringify(r.body));
    assert.strictEqual(r.body.code, "CHANGEMENT_EMAIL_INDISPONIBLE");
    assert.strictEqual(r.body.error, "Le changement d'adresse sera bientôt disponible. En attendant, contactez-nous : hitting.contact@gmail.com");
    assert.deepStrictEqual(ecritures(), []);
  });
  await test("changerEmailCoach : e-mail non vérifié → 403 EMAIL_NON_VERIFIE", async () => {
    process.env.CHANGEMENT_EMAIL_OUVERT = "1";
    refusNonVerifie(await call("changerEmailCoach", "tok-carole", { nouvelEmail: "x@club.fr" }));
    assert.deepStrictEqual(ecritures(), []);
  });

  // ===== A1 : limites d'envoi des codes (n° 13) =====
  const envoyerCode = (token, ip = "203.0.113.10", autresEntetes = {}) =>
    call("sendVerificationCode", token, {}, { "x-forwarded-for": `${ip}, 10.0.0.1`, ...autresEntetes });
  const refusLimite = (r) => {
    assert.strictEqual(r.statusCode, 429, JSON.stringify(r.body));
    assert.strictEqual(r.body.code, "LIMITE_ENVOI_CODE");
    assert.ok(typeof r.body.error === "string" && r.body.error.length > 0);
    assert.ok(Number.isInteger(r.body.reessayerDansSecondes) && r.body.reessayerDansSecondes > 0);
  };
  const codeEnregistre = (uid) => (firestoreDocs[`emailVerifications/${uid}`] || {}).code;
  // Simule n envois espacés de `pasMs` pour un compte, en avançant l'horloge
  const envoisSuccessifs = async (token, n, pasMs, ip) => {
    for (let i = 0; i < n; i++) {
      const r = await envoyerCode(token, ip);
      assert.strictEqual(r.statusCode, 200, `envoi ${i + 1} : ${JSON.stringify(r.body)}`);
      decalageHorloge += pasMs;
    }
  };

  await test("A1 : premier envoi → 200, un e-mail, code à 6 chiffres enregistré", async () => {
    const r = await envoyerCode("tok-nouveau");
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    assert.strictEqual(mailsEnvoyes.length, 1);
    assert.strictEqual(mailsEnvoyes[0].to, "nouveau@club.fr");
    assert.ok(/^\d{6}$/.test(codeEnregistre("uidNouveau")));
  });
  await test("A1 : deuxième demande sous 60 s → 429, aucun e-mail, le premier code reste valable", async () => {
    await envoyerCode("tok-nouveau");
    const premierCode = codeEnregistre("uidNouveau");
    decalageHorloge += 30 * 1000;
    const r = await envoyerCode("tok-nouveau");
    refusLimite(r);
    assert.strictEqual(r.body.error, "Patientez une minute avant de demander un nouveau code.");
    assert.ok(r.body.reessayerDansSecondes <= 30);
    assert.strictEqual(mailsEnvoyes.length, 1);
    assert.strictEqual(codeEnregistre("uidNouveau"), premierCode);
  });
  await test("A1 : nouvelle demande après 61 s → 200", async () => {
    await envoyerCode("tok-nouveau");
    decalageHorloge += 61 * 1000;
    assert.strictEqual((await envoyerCode("tok-nouveau")).statusCode, 200);
    assert.strictEqual(mailsEnvoyes.length, 2);
  });
  await test("A1 : 6e demande dans l'heure → 429 avec un délai en minutes", async () => {
    await envoisSuccessifs("tok-nouveau", 5, 2 * 60 * 1000);
    const r = await envoyerCode("tok-nouveau");
    refusLimite(r);
    assert.ok(/Réessayez dans \d+ minutes\./.test(r.body.error), r.body.error);
    assert.strictEqual(mailsEnvoyes.length, 5);
  });
  await test("A1 : 11e demande sur 24 h → 429 avec un délai en heures", async () => {
    await envoisSuccessifs("tok-nouveau", 5, 2 * 60 * 1000);
    decalageHorloge += 60 * 60 * 1000;
    await envoisSuccessifs("tok-nouveau", 5, 2 * 60 * 1000);
    decalageHorloge += 60 * 60 * 1000;
    const r = await envoyerCode("tok-nouveau");
    refusLimite(r);
    assert.ok(/Réessayez dans \d+ heures?\./.test(r.body.error), r.body.error);
  });
  await test("A1 : limite par adresse, même avec un autre compte (majuscules comprises)", async () => {
    await envoisSuccessifs("tok-nouveau", 5, 2 * 60 * 1000);
    refusLimite(await envoyerCode("tok-nouveau-bis"));
    assert.strictEqual(mailsEnvoyes.length, 5);
  });
  await test("A1 : limite par IP (30 par heure), d'autres IP passent encore", async () => {
    const memeIp = "198.51.100.7";
    for (let i = 0; i < 30; i++) {
      TOKENS[`tok-ip-${i}`] = { uid: `uidIp${i}`, email: `ip${i}@club.fr`, email_verified: false };
      assert.strictEqual((await envoyerCode(`tok-ip-${i}`, memeIp)).statusCode, 200, `envoi ${i + 1}`);
    }
    refusLimite(await envoyerCode("tok-autre", memeIp));
    assert.strictEqual((await envoyerCode("tok-autre", "198.51.100.8")).statusCode, 200);
  });
  await test("A1 : IP lue dans la première valeur de x-forwarded-for", async () => {
    firestoreDocs[`limitesEnvoiCode/ip_${require("crypto").createHash("sha256").update("192.0.2.44").digest("hex").slice(0, 40)}`] = {
      envois: Array.from({ length: 30 }, (_, i) => Date.now() - i * 1000),
    };
    refusLimite(await call("sendVerificationCode", "tok-nouveau", {}, { "x-forwarded-for": "192.0.2.44, 10.0.0.1, 10.0.0.2" }));
  });
  await test("A1 : plafond global de 300 sur 24 h → 429", async () => {
    firestoreDocs["limitesEnvoiCode/global"] = { envois: Array.from({ length: 300 }, () => Date.now() - 1000) };
    refusLimite(await envoyerCode("tok-nouveau"));
    assert.strictEqual(mailsEnvoyes.length, 0);
  });
  await test("A1 : 240e envoi global → avertissement dans les journaux, envoi fait", async () => {
    firestoreDocs["limitesEnvoiCode/global"] = { envois: Array.from({ length: 239 }, () => Date.now() - 1000) };
    const r = await envoyerCode("tok-nouveau");
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    const avertissement = calls.find((c) => c.op === "warn");
    assert.ok(avertissement && avertissement.a[0].startsWith("Plafond d'envoi des codes bientôt atteint"), JSON.stringify(avertissement));
  });
  await test("A1 : 239e envoi global → pas d'avertissement", async () => {
    firestoreDocs["limitesEnvoiCode/global"] = { envois: Array.from({ length: 238 }, () => Date.now() - 1000) };
    assert.strictEqual((await envoyerCode("tok-nouveau")).statusCode, 200);
    assert.ok(!calls.some((c) => c.op === "warn"));
  });
  await test("A1 : envois de plus de 24 h ignorés", async () => {
    firestoreDocs["limitesEnvoiCode/global"] = { envois: Array.from({ length: 300 }, () => Date.now() - 25 * 60 * 60 * 1000) };
    assert.strictEqual((await envoyerCode("tok-nouveau")).statusCode, 200);
    assert.strictEqual(firestoreDocs["limitesEnvoiCode/global"].envois.length, 1);
  });
  await test("A1 : compteurs sans adresse en clair et avec date d'expiration (TTL)", async () => {
    await envoyerCode("tok-nouveau");
    const cles = Object.keys(firestoreDocs).filter((k) => k.startsWith("limitesEnvoiCode/"));
    assert.strictEqual(cles.length, 4, cles.join(", "));
    assert.ok(cles.every((k) => !k.includes("@") && !k.includes("203.0.113.10")), cles.join(", "));
    assert.ok(cles.every((k) => typeof firestoreDocs[k].expireAt.toMillis() === "number"));
  });
  await test("A1 : Firestore indisponible → 500, aucun e-mail", async () => {
    echecTransaction = true;
    const r = await envoyerCode("tok-nouveau");
    assert.strictEqual(r.statusCode, 500);
    assert.strictEqual(mailsEnvoyes.length, 0);
  });

  // ===== A3 : photos privées (n° 4) =====
  // Début d'un vrai fichier JPEG : le serveur reconnaît le format à ses premiers octets (A8)
  const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), Buffer.from("JFIF image")]);
  const PHOTO = JPEG.toString("base64");
  const signatures = () => calls.filter((c) => c.op === "storage.sign");
  const verifierLiensSignes = (attendus) => {
    assert.ok(!calls.some((c) => c.op === "storage.makePublic"), "makePublic ne doit plus être appelé");
    const sig = signatures();
    assert.deepStrictEqual(sig.map((c) => c.nom.split("/")[0]).sort(), attendus.slice().sort());
    for (const c of sig) {
      assert.strictEqual(c.opts.version, "v4");
      assert.strictEqual(c.opts.action, "read");
      const duree = c.opts.expires - Date.now();
      assert.ok(duree > 6 * 24 * 3600 * 1000 && duree <= 7 * 24 * 3600 * 1000, `durée ${duree}`);
    }
  };
  const lienSigne = (champ) => champ && champ[0] && champ[0].url;
  const preparerResoumission = () => {
    firestoreDocs["coaches/uidAlice"] = { email: "alice@club.fr", airtableRecordId: COACH_ALICE };
    tables["Boxeurs en attente"][0].fields["Statut de validation"] = "Refusé";
  };
  const echecsPhoto = () => calls.filter((c) => c.op === "log" && c.a[1] && c.a[1].event === "PHOTO_ECHEC");

  await test("A3 : addBoxeurEnAttente → licence et photo privées, Airtable reçoit des liens signés", async () => {
    const r = await call("addBoxeurEnAttente", "tok-alice", { nom: "X", photoLicenceBase64: PHOTO, photoBoxeurBase64: PHOTO });
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    verifierLiensSignes(["licences", "boxeurs"]);
    const f = calls.find((c) => c.op === "create").fields;
    assert.ok(/^https:\/\/storage\.googleapis\.com\/b\/licences\/.+X-Goog-Signature=/.test(lienSigne(f["Photo de la licence"])));
    assert.ok(/\/boxeurs\/.+X-Goog-Signature=/.test(lienSigne(f["Photo du boxeur"])));
  });
  await test("A3 : updateBoxeur → photo du boxeur privée, lien signé", async () => {
    const r = await call("updateBoxeur", "tok-alice", { boxeurId: BOX_ALICE, photoBoxeurBase64: PHOTO });
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    verifierLiensSignes(["boxeurs"]);
    const p = calls.find((c) => c.op === "axios.patch");
    assert.ok(/X-Goog-Signature=/.test(lienSigne(p.body.fields["Photo du boxeur"])));
  });
  await test("A3 : resoumettreBoxeur → licence et photo privées, liens signés", async () => {
    preparerResoumission();
    const r = await call("resoumettreBoxeur", "tok-alice", { boxeurId: ATTENTE_ALICE, nom: "X", photoLicenceBase64: PHOTO, photoBoxeurBase64: PHOTO });
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    verifierLiensSignes(["licences", "boxeurs"]);
    const u = calls.find((c) => c.op === "update" && c.table === "Boxeurs en attente");
    assert.ok(/X-Goog-Signature=/.test(lienSigne(u.fields["Photo de la licence"])));
  });
  await test("A3 : signature impossible dans addBoxeurEnAttente → fiche créée sans photo (comme avant) + erreur journalisée sans uid", async () => {
    echecSignature = true;
    const r = await call("addBoxeurEnAttente", "tok-alice", { nom: "X", photoLicenceBase64: PHOTO });
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(calls.find((c) => c.op === "create").fields["Photo de la licence"], []);
    const logs = echecsPhoto();
    assert.strictEqual(logs.length, 1);
    assert.strictEqual(logs[0].a[1].fonction, "addBoxeurEnAttente");
    assert.strictEqual(logs[0].a[1].dossier, "licences");
    assert.strictEqual(logs[0].a[1].code, 403);
    assert.ok(!JSON.stringify(logs[0].a).includes("uidAlice"), JSON.stringify(logs[0].a));
  });
  await test("A3 : signature impossible dans updateBoxeur → modification faite sans photo + erreur journalisée", async () => {
    echecSignature = true;
    const r = await call("updateBoxeur", "tok-alice", { boxeurId: BOX_ALICE, nom: "Ok", photoBoxeurBase64: PHOTO });
    assert.strictEqual(r.statusCode, 200);
    assert.ok(!("Photo du boxeur" in calls.find((c) => c.op === "axios.patch").body.fields));
    assert.strictEqual(echecsPhoto()[0].a[1].fonction, "updateBoxeur");
  });
  await test("A3 : signature impossible dans resoumettreBoxeur → 500 (comme avant) + erreur journalisée, rien modifié", async () => {
    preparerResoumission();
    echecSignature = true;
    const r = await call("resoumettreBoxeur", "tok-alice", { boxeurId: ATTENTE_ALICE, photoLicenceBase64: PHOTO });
    assert.strictEqual(r.statusCode, 500);
    assert.ok(!calls.some((c) => c.op === "update"));
    assert.strictEqual(echecsPhoto()[0].a[1].fonction, "resoumettreBoxeur");
  });

  // ===== A4 : authentifierCoach dans les 10 fonctions (n° 12) =====
  // Pour chaque fonction : paramètres minimaux d'un appel valide pour Alice.
  const APPELS_A4 = {
    getEvenements: { body: {}, query: {} },
    getMatchsPossibles: { body: {}, query: { boxeurId: BOX_ALICE } },
    getDemandesMatch: { body: {}, query: {} },
    getNotifications: { body: {}, query: {} },
    getCombatsATraiter: { body: {}, query: {} },
    getDashboardStats: { body: {}, query: {} },
    getHistoriqueCombats: { body: {}, query: {} },
    checkConflitBoxeur: { body: {}, query: { nom: "Dupont", prenom: "Jean Pierre", date: "2027-01-10" } },
    getCoachProfile: { body: {}, query: {} },
    resoumettreBoxeur: { body: { boxeurId: ATTENTE_ALICE, nom: "X" }, query: {} },
  };
  const appelA4 = (fn, token) => call(fn, token, APPELS_A4[fn].body, {}, APPELS_A4[fn].query);
  const lectureIdentiteFirestore = () => calls.some((c) => c.op === "fs.get" && c.p.startsWith("coaches/"));

  await test("A4 : les 10 fonctions répondent pour le coach du jeton, sans lire son identité dans Firestore", async () => {
    // Pas de coaches/uidAlice : le document piégé (e-mail et fiche de Bob) serait servi
    tables["Boxeurs en attente"][0].fields["Statut de validation"] = "Refusé";
    for (const fn of Object.keys(APPELS_A4)) {
      const r = await appelA4(fn, "tok-alice");
      assert.strictEqual(r.statusCode, 200, `${fn}: ${r.statusCode} ${JSON.stringify(r.body).slice(0, 200)}`);
      if (fn !== "getNotifications") assert.ok(!lectureIdentiteFirestore(), `${fn} lit encore coaches/{uid}`);
    }
  });
  await test("A4 : sans fiche Coach → 403 sur les 10 fonctions, aucune table de données lue", async () => {
    for (const fn of Object.keys(APPELS_A4)) {
      const r = await appelA4(fn, "tok-orphan");
      assert.strictEqual(r.statusCode, 403, `${fn}: ${r.statusCode} ${JSON.stringify(r.body)}`);
      const lues = calls.filter((c) => (c.op === "select" || c.op === "find") && c.table !== "Coach").map((c) => c.table);
      assert.deepStrictEqual(lues, [], `${fn} a lu ${lues.join(", ")}`);
    }
  });
  await test("A4 : e-mail non vérifié → 403 EMAIL_NON_VERIFIE sur les 10 fonctions", async () => {
    for (const fn of Object.keys(APPELS_A4)) refusNonVerifie(await appelA4(fn, "tok-carole"));
  });
  await test("A4 : getDemandesMatch → demandes du coach du jeton, pas celles de l'e-mail piégé", async () => {
    const r = await appelA4("getDemandesMatch", "tok-alice");
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    const ids = JSON.stringify(r.body);
    assert.ok(ids.includes(DEMANDE), ids.slice(0, 300));
  });
  await test("A4 : e-mail divergent → coach retrouvé par son uid (getDemandesMatch)", async () => {
    firestoreDocs["coaches/uidAlice"] = { airtableRecordId: COACH_ALICE };
    const r = await appelA4("getDemandesMatch", "tok-alice-nouvelle");
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    assert.ok(JSON.stringify(r.body).includes(DEMANDE));
  });
  await test("A4 : getCoachProfile → profil tiré de la fiche du jeton, un seul appel Airtable", async () => {
    Object.assign(tables.Coach[0].fields, { Nom: "Martin", "Prénom": "Alice", "Téléphone": "0600000000", "Numéro d'affiliation": "A123", "Nom du club (from Club 2)": ["Club Alice"] });
    const r = await appelA4("getCoachProfile", "tok-alice");
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(r.body.profile, { nom: "Martin", prenom: "Alice", telephone: "0600000000", nomClub: "Club Alice", adresse: "", affiliation: "A123" });
    assert.strictEqual(calls.filter((c) => c.op === "select" || c.op === "find").length, 1);
  });
  await test("A4 : resoumettreBoxeur → fiche du jeton, airtableRecordId piégé (Bob) ignoré", async () => {
    tables["Boxeurs en attente"][0].fields["Statut de validation"] = "Refusé";
    const r = await appelA4("resoumettreBoxeur", "tok-alice");
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    assert.ok(calls.some((c) => c.op === "update" && c.id === ATTENTE_ALICE));
  });
  await test("A4 : getNotifications lit toujours notificationsLastSeenAt dans Firestore", async () => {
    firestoreDocs["coaches/uidAlice"] = { notificationsLastSeenAt: { toDate: () => new Date("2026-12-01T00:00:00Z") } };
    const r = await appelA4("getNotifications", "tok-alice");
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    assert.ok(calls.some((c) => c.op === "fs.get" && c.p === "coaches/uidAlice"));
  });

  // --- markNotificationsSeen : fiche Coach obligatoire (authentifierCoach) ---
  // Comme le vrai Firestore, update() d'un document absent échoue (NOT_FOUND) :
  // c'est ce qui donnait un 500 aux comptes sans fiche ni coaches/{uid}.
  const appelMarkSeen = async (token) => {
    const fsOrig = mocks["firebase-admin"].firestore;
    const fsMock = fsOrig();
    mocks["firebase-admin"].firestore = Object.assign(() => ({
      ...fsMock,
      doc: (p) => {
        const ref = fsMock.doc(p);
        return { ...ref, update: async (v) => {
          if (!firestoreDocs[p]) { const e = new Error("5 NOT_FOUND: No document to update"); e.code = 5; throw e; }
          return ref.update(v);
        } };
      },
    }), fsOrig);
    try { return await call("markNotificationsSeen", token); }
    finally { mocks["firebase-admin"].firestore = fsOrig; }
  };
  await test("markNotificationsSeen : compte sans fiche Coach → 403 FICHE_COACH_ABSENTE (plus de 500), rien écrit", async () => {
    firestoreDocs["coaches/uidOrphan"] = null;
    const r = await appelMarkSeen("tok-orphan");
    ficheAbsente(r);
    assert.ok(!calls.some((c) => c.op === "fs.update"));
    assert.strictEqual(averti("FICHE_COACH_ABSENTE").a[1].uid, "uidOrp");
  });
  await test("markNotificationsSeen : compte avec fiche → 200, notificationsLastSeenAt écrit dans coaches/{uid}", async () => {
    firestoreDocs["coaches/uidAlice"] = { email: "alice@club.fr" };
    const r = await appelMarkSeen("tok-alice");
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(r.body, { success: true });
    const maj = calls.filter((c) => c.op === "fs.update");
    assert.deepStrictEqual(maj, [{ op: "fs.update", p: "coaches/uidAlice", v: { notificationsLastSeenAt: "horodatage-now" } }]);
  });

  // --- Cache de la fiche Coach (60 s) ---
  const lecturesCoach = () => calls.filter((c) => (c.op === "select" || c.op === "find") && c.table === "Coach").length;
  await test("cache : deuxième appel dans les 60 s → fiche Coach non relue dans Airtable", async () => {
    await call("getBoxeurs", "tok-alice");
    assert.strictEqual(lecturesCoach(), 1);
    decalageHorloge += 30 * 1000;
    const r = await call("getBoxeurs", "tok-alice");
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    assert.strictEqual(lecturesCoach(), 0);
    assert.deepStrictEqual(idsRenvoyes(r), [BOX_ALICE, ATTENTE_ALICE].sort());
  });
  await test("cache : partagé entre fonctions de la même instance (getDashboardStats puis getDemandesMatch)", async () => {
    await call("getDashboardStats", "tok-alice");
    await call("getDemandesMatch", "tok-alice");
    assert.strictEqual(lecturesCoach(), 0);
  });
  await test("cache : après 60 s → fiche relue", async () => {
    await call("getBoxeurs", "tok-alice");
    decalageHorloge += 61 * 1000;
    await call("getBoxeurs", "tok-alice");
    assert.strictEqual(lecturesCoach(), 1);
  });
  await test("cache : jamais pour une fiche introuvable", async () => {
    await call("getBoxeurs", "tok-orphan");
    await call("getBoxeurs", "tok-orphan");
    assert.ok(lecturesCoach() >= 1, "la fiche doit être recherchée à chaque appel");
  });
  await test("cache : invalidé quand la version change (modification depuis une autre instance)", async () => {
    await call("getBoxeurs", "tok-alice");
    firestoreDocs["versionsFicheCoach/uidAlice"] = { version: "autre-instance" };
    await call("getBoxeurs", "tok-alice");
    assert.strictEqual(lecturesCoach(), 1);
  });
  await test("cache : changerEmailCoach invalide (même adresse, fiche Airtable resynchronisée)", async () => {
    process.env.CHANGEMENT_EMAIL_OUVERT = "1";
    firestoreDocs["coaches/uidAlice"] = { email: "alice@club.fr", airtableRecordId: COACH_ALICE };
    await call("getBoxeurs", "tok-alice-recent");
    const r = await call("changerEmailCoach", "tok-alice-recent", { nouvelEmail: "alice@club.fr" });
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    assert.ok(calls.some((c) => c.op === "fs.set" && c.p === "versionsFicheCoach/uidAlice"));
    await call("getBoxeurs", "tok-alice-recent");
    assert.strictEqual(lecturesCoach(), 1, "la fiche doit être relue après la modification");
  });
  await test("cache : deleteCoachAccount invalide", async () => {
    await call("getBoxeurs", "tok-alice");
    await call("deleteCoachAccount", "tok-alice");
    assert.ok(calls.some((c) => c.op === "fs.set" && c.p === "versionsFicheCoach/uidAlice"));
    await call("getBoxeurs", "tok-alice");
    assert.strictEqual(lecturesCoach(), 1);
  });
  await test("cache : e-mail du jeton différent → fiche relue", async () => {
    firestoreDocs["coaches/uidAlice"] = { airtableRecordId: COACH_ALICE };
    await call("getBoxeurs", "tok-alice");
    await call("getBoxeurs", "tok-alice-nouvelle");
    assert.ok(lecturesCoach() >= 1);
  });
  await test("cache : version illisible dans Firestore → cache ignoré, la requête aboutit", async () => {
    await call("getBoxeurs", "tok-alice");
    echecVersionFiche = true;
    const r = await call("getBoxeurs", "tok-alice");
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    assert.strictEqual(lecturesCoach(), 1);
  });

  // --- A5 (n° 20) : lectures Airtable restreintes, mesure avant/après ---
  // Volume : les données d'Alice + 60 lignes d'autres coachs par table.
  const AUTRES = 60;
  function peuplerVolume() {
    tables.Coach.find((c) => c.id === COACH_ALICE).fields["Boxeurs 2"] = [BOX_ALICE];
    const noms = { "Prénom de mon boxeur": "Jean Pierre", "Nom de mon boxeur": "Dupont", "Prénom du boxeur adversaire": "Karim", "Nom du boxeur adversaire": "Benali" };
    // Demande envoyée par Alice, acceptée, avec un résultat
    Object.assign(tables.Demandedematch[0].fields, {
      ...noms, Statut: "Accepté", "Date souhaitée": "2026-12-20T18:00:00.000Z", "Type combat": "Gala",
      "Affichage combat": "Dupont VS Benali", "Mon boxeur": [BOX_ALICE], "Boxeur adversaire": [BOX_BOB], "Résultats": [RESULTAT],
    });
    Object.assign(tables["Résultats"][0].fields, {
      "Demande de match": [DEMANDE], "Date du combat": "2026-11-01", "Résultat Coach A": "Victoire", "Résultat Coach B": "Défaite",
      "Type de victoire Coach A": "KO", "Boxeur A ": ["Dupont Jean Pierre"], "Boxeur B": ["Benali Karim"], "Combattants + date ": ["Dupont VS Benali"],
    });
    // Demande reçue par Alice, en attente
    tables.Demandedematch.push({ id: ID(31), fields: { ...noms, "Email Coach 1": "bob@club.fr", "Email coach 2": "alice@club.fr", Statut: "En attente", "Date souhaitée": "2026-12-28T18:00:00.000Z" } });
    // Combat livré par le boxeur d'Alice chez son ancien coach : il compte
    // toujours dans ses statistiques Hitting
    tables.Demandedematch.push({ id: ID(32), fields: { "Email Coach 1": "ancien@club.fr", "Email coach 2": "carole@club.fr", Statut: "Terminé", "Mon boxeur": [BOX_ALICE], "Boxeur adversaire": [BOX_CAROLE], "Résultats": [ID(41)] } });
    tables["Résultats"].push({ id: ID(41), fields: { "Demande de match": [ID(32)], "Email coach A": ["ancien@club.fr"], "Email coach B": ["carole@club.fr"], "Résultat Coach A": "Victoire", "Résultat Coach B": "Défaite", "Date du combat": "2025-06-01" } });
    Object.assign(tables.Boxeurs.find((b) => b.id === BOX_ALICE).fields, { "Demandedematch 7": [DEMANDE, ID(32)], "Victoires ": 3, "Défaites ": 1, "Nuls ": 0, "KO ": 1 });
    tables.Boxeurs.find((b) => b.id === BOX_BOB).fields["Demandedematch 8"] = [DEMANDE];
    tables.Boxeurs.find((b) => b.id === BOX_CAROLE).fields["Demandedematch 8"] = [ID(32)];
    // Les autres coachs
    const statuts = ["En attente", "Accepté", "Refusé"];
    for (let n = 0; n < AUTRES; n++) {
      const e1 = `autre${n}@club.fr`, e2 = `autre${n + 1}@club.fr`;
      tables.Demandedematch.push({ id: ID(1000 + n), fields: { "Email Coach 1": e1, "Email coach 2": e2, Statut: statuts[n % 3], "Date souhaitée": "2026-12-20T18:00:00.000Z", "Prénom de mon boxeur": "Jean Pierre", "Nom de mon boxeur": "Dupont", "Prénom du boxeur adversaire": `B${n}`, "Nom du boxeur adversaire": "X" } });
      tables["Résultats"].push({ id: ID(2000 + n), fields: { "Email coach A": [e1], "Email coach B": [e2], "Résultat Coach A": "Victoire", "Date du combat": "2026-10-01" } });
      tables["Matchs possibles"].push({ id: ID(3000 + n), fields: { "Email coach 1": [e1], "Email coach 2": [e2], "Boxeur 1": [ID(4000 + n)], "Boxeur 2": [ID(4001 + n)], "Nom et prénom boxeur 1": `A${n}`, "Nom et prénom boxeur 2 ": `B${n}` } });
      tables.Boxeurs.push({ id: ID(4000 + n), fields: ficheBoxeur(ID(5000 + n), e1, ID(8000 + n), `P${n}`, `N${n}`, { Sexe: "Femme", "Victoires ": 1 }) });
      tables["Boxeurs en attente"].push({ id: ID(6000 + n), fields: { "Liaison vers Coach": [COACH_BOB], "Statut de validation": "En attente" } });
    }
  }
  async function mesurer(module, fn, query = {}) {
    resetTables();
    peuplerVolume();
    moduleTeste = module;
    let r;
    try { r = await call(fn, "tok-alice", {}, {}, query); } finally { moduleTeste = null; }
    const lectures = calls.filter((c) => ["select", "find", "axios.get"].includes(c.op));
    return {
      r,
      requetes: lectures.length,
      lignes: lectures.reduce((n, c) => n + (c.op === "select" ? c.lignes : c.op === "find" ? 1 : 0), 0),
      selects: calls.filter((c) => c.op === "select"),
    };
  }
  const SCENARIOS = [
    ["getDemandesMatch"], ["getNotifications"], ["getCombatsATraiter"], ["getDashboardStats"],
    ["getHistoriqueCombats"], ["getEvenements"], ["getMatchsPossibles", { boxeurId: BOX_ALICE }],
    ["checkConflitBoxeur", { nom: "Dupont", prenom: "Jean Pierre", date: "2026-12-20" }], ["getBoxeurs"],
  ];
  const indexAvant = chargerIndexAvantA5();
  const mesures = [];
  for (const [fn, query] of SCENARIOS) {
    await test(`A5 : ${fn} → aucune table lue en entier${indexAvant ? ", réponse identique à avant A5, moins de lignes lues" : ""}`, async () => {
      const apres = await mesurer(null, fn, query);
      assert.strictEqual(apres.r.statusCode, 200, JSON.stringify(apres.r.body));
      for (const s of apres.selects) {
        assert.ok(s.opts.filterByFormula, `${fn} lit ${s.table} sans filtre`);
      }
      // Au plus les lignes d'Alice (+ la fiche Coach), aucune des 60 des autres coachs.
      // Exception : getMatchsPossibles lit une fois tous les boxeurs validés pour
      // calculer les adversaires, mais aucune demande des autres coachs.
      const boxeursLus = fn === "getMatchsPossibles" ? tables.Boxeurs.length : 0;
      if (boxeursLus) {
        const lectures = apres.selects.filter((s) => s.table === "Boxeurs");
        assert.deepStrictEqual(lectures.map((s) => [s.opts.filterByFormula, s.lignes]), [['{statut validation} = "Validé"', boxeursLus]]);
      }
      assert.ok(apres.lignes <= 8 + boxeursLus, `${fn} : ${apres.lignes} lignes lues`);
      if (!indexAvant) { mesures.push(`${fn.padEnd(22)} requêtes ${apres.requetes}, lignes ${apres.lignes} (avant : git indisponible)`); return; }
      const avant = await mesurer(indexAvant, fn, query);
      assert.strictEqual(avant.r.statusCode, 200);
      // getBoxeurs : catégorie de poids désormais calculée, date de naissance
      // retirée (testées à part) ; tout le reste doit être identique.
      if (fn === "getBoxeurs") {
        for (const b of [...apres.r.body.boxeurs, ...avant.r.body.boxeurs]) { delete b.categoriePoids; delete b.dateNaissance; }
      }
      assert.deepStrictEqual(apres.r.body, avant.r.body);
      assert.ok(apres.lignes < avant.lignes, `${fn} : ${avant.lignes} → ${apres.lignes} lignes`);
      assert.ok(apres.requetes <= avant.requetes, `${fn} : ${avant.requetes} → ${apres.requetes} requêtes`);
      mesures.push(`${fn.padEnd(22)} requêtes ${String(avant.requetes).padStart(2)} → ${String(apres.requetes).padStart(2)}   lignes lues ${String(avant.lignes).padStart(3)} → ${String(apres.lignes).padStart(2)}`);
    });
  }
  await test("A5 : statistiques Hitting → combats du boxeur chez son ancien coach toujours comptés", async () => {
    const { r } = await mesurer(null, "getBoxeurs");
    const b = r.body.boxeurs.find((x) => x.id === BOX_ALICE);
    assert.ok(b, JSON.stringify(r.body));
    assert.strictEqual(b.vicHitting, 2);
    assert.strictEqual(b.koHitting, 1);
    assert.strictEqual(b.defHitting, 0);
  });
  await test("A5 : lecture par identifiants → lots de 50, identifiants invalides jamais insérés", async () => {
    resetTables();
    const ids = [BOX_ALICE, 'rec") , TRUE()', ...Array.from({ length: 119 }, (_, k) => ID(7000 + k))];
    tables.Coach.find((c) => c.id === COACH_ALICE).fields["Boxeurs 2"] = ids;
    const r = await call("getDashboardStats", "tok-alice");
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    const lots = calls.filter((c) => c.op === "select" && c.table === "Boxeurs");
    assert.strictEqual(lots.length, 3);
    for (const l of lots) {
      assert.ok((l.opts.filterByFormula.match(/RECORD_ID\(\)/g) || []).length <= 50);
      assert.ok(!l.opts.filterByFormula.includes("TRUE()"));
    }
  });
  await test("A5 : getDashboardStats → plus de seconde lecture de la fiche Coach", async () => {
    const r = await call("getDashboardStats", "tok-alice");
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    assert.strictEqual(calls.filter((c) => c.op === "find" && c.table === "Coach").length, 0);
  });
  await test("A5 : getBoxeurs → plus d'appel « test » préalable à Airtable", async () => {
    const r = await call("getBoxeurs", "tok-alice");
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    assert.strictEqual(calls.filter((c) => c.op === "axios.get").length, 0);
  });

  // --- A6 (n° 23) : syncTelephoneCoach ---
  async function declencherTelephone(uid, avant, apres, docActuel = apres) {
    firestoreDocs[`coaches/${uid}`] = docActuel;
    calls.length = 0;
    console.log = () => {};
    try {
      await fns.syncTelephoneCoach({ params: { coachId: uid }, data: { before: { data: () => avant }, after: { data: () => apres } } });
    } finally { console.log = consoleLog; }
  }
  const majTelephone = () => calls.filter((c) => c.op === "update" && c.table === "Coach");
  const journal = (op) => JSON.stringify(calls.filter((c) => c.op === op));
  const NUM = "07 11 22 33 44";

  await test("A6 : numéro changé → fiche Coach du coach mise à jour, cache invalidé, rien écrit dans coaches/", async () => {
    await declencherTelephone("uidAlice", { telephone: "06 00 00 00 00" }, { telephone: NUM });
    assert.deepStrictEqual(majTelephone().map((c) => [c.id, c.fields]), [[COACH_ALICE, { "Téléphone": NUM }]]);
    assert.ok(calls.some((c) => c.op === "fs.set" && c.p === "versionsFicheCoach/uidAlice"));
    assert.ok(!calls.some((c) => ["fs.set", "fs.update"].includes(c.op) && c.p.startsWith("coaches/")));
  });
  await test("A6 : seul l'avatar change → aucun appel Airtable", async () => {
    await declencherTelephone("uidAlice", { telephone: NUM, avatarUrl: "a" }, { telephone: NUM, avatarUrl: "b" });
    assert.strictEqual(calls.filter((c) => ["select", "update", "find"].includes(c.op)).length, 0);
  });
  await test("A6 : numéro au format refusé (nombre, 200 caractères, lettres) → rien écrit", async () => {
    for (const mauvais of [612345678, "0".repeat(200), "06 ab cd"]) {
      await declencherTelephone("uidAlice", { telephone: "06" }, { telephone: mauvais });
      assert.strictEqual(majTelephone().length, 0, String(mauvais));
      assert.ok(journal("warn").includes("FORMAT"));
    }
  });
  await test("A6 : e-mail non vérifié ou compte Auth absent → rien lu ni écrit dans Airtable", async () => {
    authUsers.uidAlice.emailVerified = false;
    await declencherTelephone("uidAlice", { telephone: "06" }, { telephone: NUM });
    assert.strictEqual(calls.filter((c) => ["select", "update"].includes(c.op)).length, 0);
    assert.ok(journal("warn").includes("EMAIL_NON_VERIFIE"));
    await declencherTelephone("uidFantome", { telephone: "06" }, { telephone: NUM });
    assert.strictEqual(calls.filter((c) => ["select", "update"].includes(c.op)).length, 0);
  });
  await test("A6 : aucune fiche pour l'uid → rien écrit (journalisé)", async () => {
    await declencherTelephone("uidOrphan", { telephone: "06" }, { telephone: NUM });
    assert.strictEqual(majTelephone().length, 0);
    assert.ok(journal("warn").includes("AUCUNE_FICHE"));
  });
  await test("A6 : deux fiches au même uid → celle à l'e-mail du compte ; sinon rien", async () => {
    tables.Coach.push({ id: ID(8), fields: { Email: "doublon@club.fr", "Firebase UID": "uidAlice" } });
    await declencherTelephone("uidAlice", { telephone: "06" }, { telephone: NUM });
    assert.deepStrictEqual(majTelephone().map((c) => c.id), [COACH_ALICE]);
    tables.Coach.find((c) => c.id === COACH_ALICE).fields.Email = "ancienne@club.fr";
    await declencherTelephone("uidAlice", { telephone: "06" }, { telephone: "07" });
    assert.strictEqual(majTelephone().length, 0);
    assert.ok(journal("warn").includes("FICHES_AMBIGUES"));
  });
  await test("A6 : airtableRecordId piégé (Bob) dans coaches/ ignoré", async () => {
    await declencherTelephone("uidAlice", { telephone: "06" }, { telephone: NUM }, { telephone: NUM, airtableRecordId: COACH_BOB });
    assert.deepStrictEqual(majTelephone().map((c) => c.id), [COACH_ALICE]);
  });
  await test("A6 : valeur actuelle de Firestore écrite, pas celle de l'événement (désordre)", async () => {
    await declencherTelephone("uidAlice", { telephone: "06" }, { telephone: "07" }, { telephone: "08 08 08 08 08" });
    assert.deepStrictEqual(majTelephone().map((c) => c.fields), [{ "Téléphone": "08 08 08 08 08" }]);
  });
  await test("A6 : fiche déjà à jour → aucune écriture ; numéro effacé → champ vidé", async () => {
    tables.Coach.find((c) => c.id === COACH_ALICE).fields["Téléphone"] = NUM;
    await declencherTelephone("uidAlice", { telephone: "06" }, { telephone: ` ${NUM} ` });
    assert.strictEqual(majTelephone().length, 0);
    await declencherTelephone("uidAlice", { telephone: NUM }, { telephone: "" });
    assert.deepStrictEqual(majTelephone().map((c) => c.fields), [{ "Téléphone": null }]);
  });
  await test("A6 : échec Airtable → erreur journalisée sans numéro ni uid, cache non invalidé", async () => {
    echecUpdateAirtable = `INVALID_VALUE_FOR_COLUMN: "${NUM}" refusé pour uidAlice`;
    await declencherTelephone("uidAlice", { telephone: "06" }, { telephone: NUM });
    const erreurs = journal("log");
    assert.ok(erreurs.includes("TELEPHONE_SYNC_ECHEC"), erreurs);
    assert.ok(erreurs.includes(COACH_ALICE));
    assert.ok(!erreurs.includes(NUM) && !erreurs.includes("uidAlice"), erreurs);
    assert.ok(!calls.some((c) => c.op === "fs.set" && c.p === "versionsFicheCoach/uidAlice"));
  });
  await test("A6 : document coaches/ supprimé entre-temps → rien", async () => {
    await declencherTelephone("uidAlice", { telephone: "06" }, { telephone: NUM }, null);
    assert.strictEqual(calls.filter((c) => ["select", "update"].includes(c.op)).length, 0);
  });

  // --- A7 (n° 11) : demandes et résultats rattachés aux fiches Coach ---
  const pushes = () => calls.filter((c) => c.op === "axios.post" && c.url.includes("exp.host")).map((c) => c.body.to);
  // Demande d'Alice à Bob reliée aux deux fiches, acceptée, avec son résultat
  function relier() {
    Object.assign(tables.Demandedematch[0].fields, {
      "Coach demandeur": [COACH_ALICE], "UID coach demandeur": ["uidAlice"],
      "Coach destinataire": [COACH_BOB], "UID coach destinataire": ["uidBob"],
      Statut: "Accepté", "Date souhaitée": "2099-01-10T18:00:00.000Z", "Affichage combat": "Dupont VS Benali",
      "Prénom de mon boxeur": "Jean Pierre", "Nom de mon boxeur": "Dupont", "Prénom du boxeur adversaire": "Karim", "Nom du boxeur adversaire": "Benali",
    });
    Object.assign(tables["Résultats"][0].fields, {
      "UID coach A": ["uidAlice"], "UID coach B": ["uidBob"], "Demande de match": [DEMANDE],
      "Date du combat": "2026-11-01", "Résultat Coach A": "Victoire",
    });
  }
  // Changement d'adresse complet (Auth et fiche Coach), demandes et résultats
  // gardant l'ancienne adresse dans leurs champs texte
  const changerAdresse = (ficheId, email) => { tables.Coach.find((c) => c.id === ficheId).fields.Email = email; };

  await test("A7 : addDemandeMatch → liens Coach demandeur et destinataire remplis, e-mails toujours écrits", async () => {
    const r = await call("addDemandeMatch", "tok-alice", { boxeurId: BOX_ALICE, adversaireId: BOX_BOB });
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    const f = demandeCreee();
    assert.deepStrictEqual(f["Coach demandeur"], [COACH_ALICE]);
    assert.deepStrictEqual(f["Coach destinataire"], [COACH_BOB]);
    assert.strictEqual(f["Email Coach 1"], "alice@club.fr");
    assert.strictEqual(f["Email coach 2"], "bob@club.fr");
  });
  await test("A7 : addDemandeMatch, e-mail adverse sur deux fiches → demande créée sans lien destinataire, avertissement sans e-mail", async () => {
    tables.Coach.push({ id: ID(9), fields: { Email: "BOB@club.fr" } });
    const r = await call("addDemandeMatch", "tok-alice", { boxeurId: BOX_ALICE, adversaireId: BOX_BOB });
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    const f = demandeCreee();
    assert.ok(!("Coach destinataire" in f), JSON.stringify(f));
    assert.deepStrictEqual(f["Coach demandeur"], [COACH_ALICE]);
    const avert = journal("warn");
    assert.ok(avert.includes("FICHES_MULTIPLES") && !avert.includes("@"), avert);
  });
  await test("A7 : notification d'une nouvelle demande envoyée par l'UID du destinataire", async () => {
    firestoreDocs["coaches/uidBob"] = { email: "bob.nouveau@club.fr", expoPushToken: "jeton-bob" };
    await call("addDemandeMatch", "tok-alice", { boxeurId: BOX_ALICE, adversaireId: BOX_BOB });
    assert.deepStrictEqual(pushes(), ["jeton-bob"]);
  });
  await test("A7 : après un changement d'e-mail, Alice retrouve demandes, notifications, calendrier, combats, historique, stats et conflits", async () => {
    relier();
    changerAdresse(COACH_ALICE, "alice.nouvelle@club.fr");
    const t = "tok-alice-nouvelle";
    const d = await call("getDemandesMatch", t);
    assert.deepStrictEqual(d.body.envoyees.map((x) => x.id), [DEMANDE], JSON.stringify(d.body));
    const n = await call("getNotifications", t);
    assert.deepStrictEqual(n.body.demandesEnAttente.map((x) => [x.id, x.type]), [[DEMANDE, "envoyee"]], JSON.stringify(n.body));
    assert.ok(!("_demandeur" in n.body.demandesEnAttente[0]), "champ interne renvoyé");
    const e = await call("getEvenements", t);
    assert.deepStrictEqual(e.body.combats.map((x) => x.id), [DEMANDE], JSON.stringify(e.body));
    const c = await call("getCombatsATraiter", t);
    assert.deepStrictEqual(c.body.combatsATraiter.map((x) => [x.id, x.role]), [[RESULTAT, "A"]], JSON.stringify(c.body));
    assert.ok(!("_estA" in c.body.combatsATraiter[0]), "champ interne renvoyé");
    const h = await call("getHistoriqueCombats", t);
    assert.deepStrictEqual(h.body.combats.map((x) => [x.id, x.resultat]), [[RESULTAT, "Victoire"]], JSON.stringify(h.body));
    const s = await call("getDashboardStats", t);
    assert.strictEqual(s.body.stats.totalWins, 1, JSON.stringify(s.body));
    const k = await call("checkConflitBoxeur", t, {}, {}, { nom: "Dupont", prenom: "Jean Pierre", date: "2099-01-10" });
    assert.strictEqual(k.body.conflit, "confirme", JSON.stringify(k.body));
    const sub = await call("submitResultatCombat", t, { resultatId: RESULTAT, gagnant: "monBoxeur" });
    assert.strictEqual(sub.statusCode, 200, JSON.stringify(sub.body));
    assert.ok("Résultat Coach A" in calls.find((x) => x.op === "axios.patch").body.fields);
  });
  await test("A7 : après un changement d'e-mail, Bob répond à la demande ; Alice est notifiée par son UID", async () => {
    relier();
    tables.Demandedematch[0].fields.Statut = "En attente";
    changerAdresse(COACH_BOB, "bob.nouveau@club.fr");
    firestoreDocs["coaches/uidAlice"] = { email: "alice@club.fr", expoPushToken: "jeton-alice" };
    const r = await call("updateDemandeMatch", "tok-bob-nouveau", { demandeId: DEMANDE, statut: "Accepté" });
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(pushes(), ["jeton-alice"]);
  });
  await test("A7 : lien rempli prioritaire — l'ancienne adresse de Bob, reprise par un autre compte, ne donne accès à rien", async () => {
    relier();
    tables.Demandedematch[0].fields.Statut = "En attente";
    changerAdresse(COACH_BOB, "bob.nouveau@club.fr");
    TOKENS["tok-repreneur"] = { uid: "uidRepreneur", email: "bob@club.fr", email_verified: true };
    tables.Coach.push({ id: ID(9), fields: { Email: "bob@club.fr", "Firebase UID": "uidRepreneur" } });
    try {
      const t = "tok-repreneur";
      assert.strictEqual((await call("updateDemandeMatch", t, { demandeId: DEMANDE, statut: "Accepté" })).statusCode, 403);
      assert.strictEqual((await call("submitResultatCombat", t, { resultatId: RESULTAT, gagnant: "monBoxeur" })).statusCode, 403);
      assert.deepStrictEqual((await call("getDemandesMatch", t)).body.recues, []);
      assert.deepStrictEqual((await call("getHistoriqueCombats", t)).body.combats, []);
      assert.deepStrictEqual((await call("getNotifications", t)).body.demandesEnAttente, []);
      assert.deepStrictEqual((await call("getEvenements", t)).body.combats, []);
    } finally { delete TOKENS["tok-repreneur"]; }
  });
  await test("A7 : demande reliée d'un seul côté → l'autre côté reconnu par l'e-mail, comme avant", async () => {
    Object.assign(tables.Demandedematch[0].fields, { "Coach demandeur": [COACH_ALICE], "UID coach demandeur": ["uidAlice"] });
    assert.strictEqual((await call("updateDemandeMatch", "tok-bob", { demandeId: DEMANDE, statut: "Accepté" })).statusCode, 200);
    assert.strictEqual((await call("updateDemandeMatch", "tok-alice", { demandeId: DEMANDE, statut: "Accepté" })).statusCode, 403);
  });
  await test("A7 : getMatchsPossibles → une demande d'un autre coach (e-mail contenant le sien) ne masque plus un match", async () => {
    tables.Demandedematch[0].fields = {
      "Email Coach 1": "ba@club.fr", "Email coach 2": "x@club.fr", Statut: "En attente",
      "Prénom de mon boxeur": "Jean Pierre", "Nom de mon boxeur": "Dupont", "Prénom du boxeur adversaire": "Karim", "Nom du boxeur adversaire": "Benali",
    };
    tables.Coach.find((c) => c.id === COACH_ALICE).fields.Email = "a@club.fr";
    TOKENS["tok-a"] = { uid: "uidAlice", email: "a@club.fr", email_verified: true };
    tables["Matchs possibles"][0].fields["Email coach 1"] = ["a@club.fr"];
    try {
      const r = await call("getMatchsPossibles", "tok-a", {}, {}, { boxeurId: BOX_ALICE });
      assert.deepStrictEqual(r.body.matchs.map((m) => m.adversaireId), [BOX_BOB], JSON.stringify(r.body));
    } finally { delete TOKENS["tok-a"]; }
  });
  await test("A7 : rappels de la veille envoyés par l'UID de chaque coach", async () => {
    relier();
    firestoreDocs["coaches/uidAlice"] = { expoPushToken: "jeton-alice" };
    firestoreDocs["coaches/uidBob"] = { expoPushToken: "jeton-bob" };
    calls.length = 0;
    console.log = () => {};
    try { await fns.rappelsEvenements({}); } finally { console.log = consoleLog; }
    assert.deepStrictEqual(pushes(), ["jeton-alice", "jeton-bob"]);
  });
  await test("A7 : préfiltre — UID du jeton et e-mail, sur les deux côtés", async () => {
    await call("getDemandesMatch", "tok-alice");
    const s = calls.find((c) => c.op === "select" && c.table === "Demandedematch");
    for (const morceau of ['FIND("uidAlice", {UID coach demandeur} & "")', 'FIND("uidAlice", {UID coach destinataire} & "")', 'FIND("alice@club.fr", LOWER({Email coach 2} & ""))']) {
      assert.ok(s.opts.filterByFormula.includes(morceau), s.opts.filterByFormula);
    }
  });

  // --- A8 (n° 16) : affiche enregistrée par le serveur, images contrôlées ---
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("png")]).toString("base64");
  const HEIC = Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x18]), Buffer.from("ftypheic"), Buffer.alloc(8)]).toString("base64");
  const TROP_LOURDE = Buffer.concat([JPEG, Buffer.alloc(8 * 1024 * 1024)]).toString("base64");
  const EVT = { titre: "Gala de Noël", dateHeure: "2099-12-20T19:00:00.000Z", adresse: "Gymnase" };
  const evtCree = () => { const c = calls.find((x) => x.op === "create" && x.table === "Événements"); return c ? c.fields : null; };
  const ecrituresStorage = () => calls.filter((c) => c.op.startsWith("storage."));
  const preparerCoach = () => { firestoreDocs["coaches/uidAlice"] = { clubId: CLUB_ALICE }; };

  await test("A8 : affiche JPEG → privée dans affiches/, Airtable reçoit un lien signé de 7 jours", async () => {
    preparerCoach();
    const r = await call("addEvenement", "tok-alice", { ...EVT, afficheBase64: PHOTO });
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    const save = calls.find((c) => c.op === "storage.save");
    assert.ok(/^affiches\/uidAlice_\d+\.jpg$/.test(save.nom), save.nom);
    assert.strictEqual(save.contentType, "image/jpeg");
    assert.strictEqual(save.taille, JPEG.length);
    verifierLiensSignes(["affiches"]);
    const photo = evtCree()["Photo du gala"];
    assert.ok(/^https:\/\/storage\.googleapis\.com\/b\/affiches\/.+X-Goog-Signature=/.test(photo[0].url), JSON.stringify(photo));
    assert.strictEqual(photo[0].filename, "affiche.jpg");
  });
  await test("A8 : affiche PNG → type et extension PNG", async () => {
    preparerCoach();
    const r = await call("addEvenement", "tok-alice", { ...EVT, afficheBase64: PNG });
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    const save = calls.find((c) => c.op === "storage.save");
    assert.ok(save.nom.endsWith(".png") && save.contentType === "image/png", JSON.stringify(save));
    assert.strictEqual(evtCree()["Photo du gala"][0].filename, "affiche.png");
  });
  await test("A8 : affiche de plus de 8 Mo → 400 IMAGE_TROP_LOURDE, rien enregistré ni publié", async () => {
    preparerCoach();
    const r = await call("addEvenement", "tok-alice", { ...EVT, afficheBase64: TROP_LOURDE });
    assert.strictEqual(r.statusCode, 400);
    assert.strictEqual(r.body.code, "IMAGE_TROP_LOURDE");
    assert.deepStrictEqual([ecrituresStorage().length, evtCree()], [0, null]);
  });
  await test("A8 : HEIC, texte quelconque ou base64 invalide → 400 IMAGE_FORMAT, rien enregistré ni publié", async () => {
    preparerCoach();
    for (const mauvais of [HEIC, Buffer.from("<script>").toString("base64"), "@@pas du base64@@", 42]) {
      const r = await call("addEvenement", "tok-alice", { ...EVT, afficheBase64: mauvais });
      assert.strictEqual(r.statusCode, 400, String(mauvais).slice(0, 20));
      assert.strictEqual(r.body.code, "IMAGE_FORMAT");
      assert.deepStrictEqual([ecrituresStorage().length, evtCree()], [0, null]);
    }
  });
  await test("A8 : ancienne app (adresse dans photoUrl) → événement publié sans affiche, adresse jamais transmise ni journalisée", async () => {
    preparerCoach();
    for (const [url, schema] of [["file:///var/mobile/Containers/Data/affiche.jpg", "file"], ["https://exemple.fr/x.jpg", "https"]]) {
      const r = await call("addEvenement", "tok-alice", { ...EVT, photoUrl: url });
      assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
      assert.ok(!("Photo du gala" in evtCree()), JSON.stringify(evtCree()));
      const avert = journal("warn");
      assert.ok(avert.includes("AFFICHE_URL_IGNOREE") && avert.includes(`"schema":"${schema}"`), avert);
      assert.ok(!avert.includes("exemple.fr") && !avert.includes("/var/mobile"), avert);
    }
  });
  await test("A8 : échec Storage ou signature → 500 AFFICHE_NON_ENREGISTREE, rien publié, erreur journalisée", async () => {
    preparerCoach();
    echecSignature = true;
    const r = await call("addEvenement", "tok-alice", { ...EVT, afficheBase64: PHOTO });
    assert.strictEqual(r.statusCode, 500);
    assert.strictEqual(r.body.code, "AFFICHE_NON_ENREGISTREE");
    assert.strictEqual(evtCree(), null);
    assert.strictEqual(echecsPhoto()[0].a[1].fonction, "addEvenement");
  });
  await test("A8 : coach non inscrit → 403 avant tout enregistrement de l'affiche", async () => {
    firestoreDocs["coaches/uidAlice"] = null;
    const r = await call("addEvenement", "tok-alice", { ...EVT, afficheBase64: PHOTO });
    assert.strictEqual(r.statusCode, 403);
    assert.strictEqual(ecrituresStorage().length, 0);
  });
  await test("A8 : photos des boxeurs (3 fonctions A3) → mauvais format ou trop lourde : 400 avec le champ en cause, rien écrit", async () => {
    preparerResoumission();
    const cas = [
      ["addBoxeurEnAttente", { nom: "X", photoLicenceBase64: PHOTO, photoBoxeurBase64: HEIC }, "photoBoxeur", "IMAGE_FORMAT"],
      ["addBoxeurEnAttente", { nom: "X", photoLicenceBase64: TROP_LOURDE }, "photoLicence", "IMAGE_TROP_LOURDE"],
      ["updateBoxeur", { boxeurId: BOX_ALICE, nom: "Y", photoBoxeurBase64: HEIC }, "photoBoxeur", "IMAGE_FORMAT"],
      ["resoumettreBoxeur", { boxeurId: ATTENTE_ALICE, nom: "X", photoLicenceBase64: HEIC }, "photoLicence", "IMAGE_FORMAT"],
      ["resoumettreBoxeur", { boxeurId: ATTENTE_ALICE, nom: "X", photoBoxeurBase64: TROP_LOURDE }, "photoBoxeur", "IMAGE_TROP_LOURDE"],
    ];
    for (const [fn, body, champ, code] of cas) {
      const r = await call(fn, "tok-alice", body);
      assert.strictEqual(r.statusCode, 400, `${fn} ${JSON.stringify(r.body)}`);
      assert.deepStrictEqual([r.body.code, r.body.champ], [code, champ], fn);
      assert.ok(!calls.some((c) => c.op.startsWith("storage.") || ["create", "update", "axios.patch"].includes(c.op)), fn);
    }
  });
  await test("A8 : photo d'un boxeur en PNG → enregistrée en PNG", async () => {
    const r = await call("updateBoxeur", "tok-alice", { boxeurId: BOX_ALICE, photoBoxeurBase64: PNG });
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    const save = calls.find((c) => c.op === "storage.save");
    assert.ok(save.nom.endsWith(".png") && save.contentType === "image/png", JSON.stringify(save));
  });
  await test("A8 : formats reconnus aux premiers octets (GIF, WebP, préfixe data: toléré)", async () => {
    const { lireImageBase64 } = require(path.join(__dirname, "..", "imagesRecues.js"));
    const gif = Buffer.from("GIF89a....").toString("base64");
    const webp = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPVP8 ")]).toString("base64");
    assert.strictEqual(lireImageBase64(gif).image.type, "image/gif");
    assert.strictEqual(lireImageBase64(webp).image.ext, "webp");
    assert.strictEqual(lireImageBase64(`data:image/jpeg;base64,${PHOTO}`).image.type, "image/jpeg");
    assert.strictEqual(lireImageBase64(Buffer.from("RIFF0000AVI ").toString("base64")).code, "IMAGE_FORMAT");
  });

  console.log("\nMesure A5 (n° 20) — données d'Alice + " + AUTRES + " lignes d'autres coachs par table :");
  console.log(mesures.map((m) => "  " + m).join("\n") + "\n");
  console.log(results.join("\n"));
  const echecs = results.filter((r) => r.startsWith("❌")).length;
  console.log(`\n${results.length - echecs}/${results.length} tests réussis`);
  process.exit(echecs ? 1 : 0);
})();
