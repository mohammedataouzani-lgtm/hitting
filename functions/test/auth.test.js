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
let tables, firestoreDocs, authUsers, echecUpdateAirtable, echecGetUser;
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
      { id: BOX_ALICE, fields: { Coach: [COACH_ALICE], "Prénom": "Jean Pierre", "Nom du boxeur": "Dupont" } },
      { id: BOX_BOB, fields: { Coach: [COACH_BOB], "Prénom": "Karim", "Nom du boxeur": "Benali" } },
      { id: BOX_CAROLE, fields: { Coach: [COACH_CAROLE], "Prénom": "Lina", "Nom du boxeur": "Martin" } },
    ],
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
      { id: ATTENTE_ALICE, fields: { "Liaison vers Coach": [COACH_ALICE] } },
    ],
  };
}
const calls = [];

// Seule la recherche exacte du coach par e-mail est évaluée. Les préfiltres
// FIND(...) renvoient toute la table : le code doit faire le contrôle exact lui-même.
function matchFormula(rec, formula) {
  if (!formula) return true;
  const m = formula.match(/^LOWER\(TRIM\(\{Email\}\)\) = "(.*)"$/);
  if (m) return String(rec.fields.Email || "").trim().toLowerCase() === m[1];
  return true;
}

function fakeBase(tableName) {
  const rows = () => tables[tableName] || [];
  return {
    select: (opts = {}) => ({
      all: async () => rows().filter((r) => matchFormula(r, opts.filterByFormula))
        .slice(0, opts.maxRecords || 1e9).map((r) => ({ ...r, _rawJson: { createdTime: "2026-01-01" } })),
    }),
    find: async (id) => {
      const r = rows().find((x) => x.id === id);
      if (!r) { const e = new Error("NOT_FOUND"); e.statusCode = 404; throw e; }
      return r;
    },
    create: async (fields) => { calls.push({ op: "create", table: tableName, fields }); return { id: ID(99) }; },
    update: async (id, fields) => {
      if (echecUpdateAirtable) throw new Error("Airtable indisponible");
      calls.push({ op: "update", table: tableName, id, fields }); return { id };
    },
    destroy: async (id) => { calls.push({ op: "destroy", table: tableName, id }); return { id }; },
  };
}

const mocks = {
  "firebase-functions/v2/https": { onRequest: (opts, h) => h },
  "firebase-functions/v2/firestore": { onDocumentCreated: (o, h) => h },
  "firebase-functions/v2": { setGlobalOptions: () => {} },
  "firebase-functions/v2/scheduler": { onSchedule: (o, h) => h },
  "firebase-functions": { logger: { error: (...a) => calls.push({ op: "log", a }), info: () => {} } },
  nodemailer: { createTransport: () => ({}) },
  axios: {
    post: async (url, body) => { calls.push({ op: "axios.post", url, body }); return { data: { id: ID(98) } }; },
    patch: async (url, body) => { calls.push({ op: "axios.patch", url, body }); return { data: {} }; },
    get: async () => ({ data: {} }),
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
          get: async () => { const d = data(); return { exists: !!d, data: () => d, get: (k) => (d ? d[k] : undefined) }; },
          update: async (v) => { calls.push({ op: "fs.update", p, v }); },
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
      runTransaction: async (f) => f({
        get: async (ref) => ref.get(),
        set: (ref, v) => calls.push({ op: "tx.set", p: ref.path, v }),
      }),
    }), { FieldValue: {}, Timestamp: {} }),
    storage: () => ({ bucket: () => ({ name: "b", file: () => ({ save: async () => {}, makePublic: async () => {} }) }) }),
  },
};
const origLoad = Module._load;
Module._load = function (request, ...rest) { return mocks[request] || origLoad.call(this, request, ...rest); };

// Les handlers journalisent beaucoup : on coupe console.log pendant les appels.
const consoleLog = console.log;
const fns = require(path.join(__dirname, "..", "index.js"));

async function call(fn, token, body = {}) {
  const res = {
    statusCode: 200, body: null, set() {},
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
    send(b) { this.body = b; return this; },
  };
  const req = { method: "POST", headers: token ? { authorization: `Bearer ${token}` } : {}, body, query: {} };
  calls.length = 0;
  console.log = () => {};
  try { await fns[fn](req, res); } finally { console.log = consoleLog; }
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
  await test("addDemandeMatch : e-mails pris du jeton et de Matchs possibles, pas du client", async () => {
    const r = await call("addDemandeMatch", "tok-alice", { boxeurId: BOX_ALICE, adversaireId: BOX_BOB, emailCoach1: "pirate@x.fr", emailCoach2: "spam@x.fr" });
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    const f = demandeCreee();
    assert.strictEqual(f["Email Coach 1"], "alice@club.fr");
    assert.strictEqual(f["Email coach 2"], "bob@club.fr");
  });
  await test("addDemandeMatch : boxeur d'un autre coach → 403", async () => {
    const r = await call("addDemandeMatch", "tok-alice", { boxeurId: BOX_BOB, adversaireId: BOX_ALICE });
    assert.strictEqual(r.statusCode, 403);
    assert.strictEqual(demandeCreee(), null);
  });
  await test("addDemandeMatch : adversaire absent des matchs possibles → 403", async () => {
    tables.Boxeurs.push({ id: ID(22), fields: { Coach: [COACH_BOB] } });
    const r = await call("addDemandeMatch", "tok-alice", { boxeurId: BOX_ALICE, adversaireId: ID(22) });
    assert.strictEqual(r.statusCode, 403);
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
  await test("ancienne app : adversaire inconnu des matchs possibles → 403", async () => {
    const r = await call("addDemandeMatch", "tok-alice", { ...ancienneApp, prenomAdversaire: "Inconnu", nomAdversaire: "Total" });
    assert.strictEqual(r.statusCode, 403);
  });
  await test("ancienne app : homonymes chez le coach, tous deux matchés → 409, rien créé", async () => {
    tables.Boxeurs.push({ id: ID(23), fields: { Coach: [COACH_ALICE], "Prénom": "Jean", "Nom du boxeur": "Pierre Dupont" } });
    tables["Matchs possibles"].push({ id: ID(51), fields: { ...tables["Matchs possibles"][0].fields, "Boxeur 1": [ID(23)] } });
    const r = await call("addDemandeMatch", "tok-alice", ancienneApp);
    assert.strictEqual(r.statusCode, 409);
    assert.strictEqual(demandeCreee(), null);
  });
  await test("ancienne app : homonyme sans match avec cet adversaire → pas d'ambiguïté, 200", async () => {
    tables.Boxeurs.push({ id: ID(23), fields: { Coach: [COACH_ALICE], "Prénom": "Jean", "Nom du boxeur": "Pierre Dupont" } });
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
  const logue = (evenement) => calls.some((c) => c.op === "log" && c.a[1] && c.a[1].event === evenement);
  await test("repli : e-mail Auth changé, fiche retrouvée par airtableRecordId → 200 + log", async () => {
    firestoreDocs["coaches/uidAlice"] = { email: "alice@club.fr", airtableRecordId: COACH_ALICE };
    const r = await call("addBoxeurEnAttente", "tok-alice-nouvelle", { nom: "X" });
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(calls.find((c) => c.op === "create").fields["Liaison vers Coach"], [COACH_ALICE]);
    assert.ok(logue("COACH_EMAIL_DIVERGENT"));
  });
  await test("repli : l'e-mail utilisé ensuite est celui de la fiche (Bob répond à sa demande)", async () => {
    firestoreDocs["coaches/uidBob"] = { airtableRecordId: COACH_BOB };
    const r = await call("updateDemandeMatch", "tok-bob-nouveau", { demandeId: DEMANDE, statut: "Accepté" });
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
  });
  await test("repli : airtableRecordId vers la fiche d'un autre coach → 403 + log", async () => {
    // Document piégé par défaut : airtableRecordId = fiche de Bob, Firebase UID uidBob
    const r = await call("addBoxeurEnAttente", "tok-orphan", { nom: "X" });
    assert.strictEqual(r.statusCode, 403);
    assert.ok(logue("COACH_REPLI_UID_REFUSE"));
    assert.ok(!calls.some((c) => c.op === "create"));
  });
  await test("repli : fiche sans Firebase UID → 403", async () => {
    delete tables.Coach[0].fields["Firebase UID"];
    firestoreDocs["coaches/uidAlice"] = { airtableRecordId: COACH_ALICE };
    assert.strictEqual((await call("addBoxeurEnAttente", "tok-alice-nouvelle", { nom: "X" })).statusCode, 403);
  });
  await test("repli : airtableRecordId absent ou fiche supprimée → 403", async () => {
    firestoreDocs["coaches/uidAlice"] = { email: "alice@club.fr" };
    assert.strictEqual((await call("addBoxeurEnAttente", "tok-alice-nouvelle", { nom: "X" })).statusCode, 403);
    firestoreDocs["coaches/uidAlice"] = { airtableRecordId: ID(555) };
    assert.strictEqual((await call("addBoxeurEnAttente", "tok-alice-nouvelle", { nom: "X" })).statusCode, 403);
  });

  // --- getBoxeurs ---
  const idsRenvoyes = (r) => r.body.boxeurs.map((b) => b.id).sort();
  await test("getBoxeurs : seulement les boxeurs liés à la fiche du coach (préfiltre FIND ignoré)", async () => {
    tables["Boxeurs en attente"].push({ id: ID(61), fields: { "Liaison vers Coach": [COACH_BOB] } });
    const r = await call("getBoxeurs", "tok-alice");
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(idsRenvoyes(r), [BOX_ALICE, ATTENTE_ALICE].sort());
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
  await test("addEvenement : coach inscrit et vérifié → 200, club tiré de son profil", async () => {
    firestoreDocs["coaches/uidAlice"] = { email: "alice@club.fr", clubId: CLUB_ALICE };
    const r = await call("addEvenement", "tok-alice", { ...evenement, clubId: CLUB_PIRATE });
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(evenementCree().fields["Club organisateur"], [CLUB_ALICE]);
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

  console.log(results.join("\n"));
  const echecs = results.filter((r) => r.startsWith("❌")).length;
  console.log(`\n${results.length - echecs}/${results.length} tests réussis`);
  process.exit(echecs ? 1 : 0);
})();
