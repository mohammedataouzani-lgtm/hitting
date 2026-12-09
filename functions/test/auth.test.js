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
  "tok-alice": { uid: "uidAlice", email: "alice@club.fr" },
  "tok-bob": { uid: "uidBob", email: "bob@club.fr" },
  "tok-orphan": { uid: "uidOrphan", email: "orphan@club.fr" },
};
const ID = (n) => "rec" + String(n).padStart(14, "0");
const COACH_ALICE = ID(1), COACH_BOB = ID(2);
const CLUB_ALICE = ID(10), CLUB_PIRATE = ID(11);
const BOX_ALICE = ID(20), BOX_BOB = ID(21);
const DEMANDE = ID(30), RESULTAT = ID(40), MATCH = ID(50), ATTENTE_ALICE = ID(60);

let tables;
function resetTables() {
  tables = {
    Coach: [
      { id: COACH_ALICE, fields: { Email: "Alice@Club.fr", "Firebase UID": "uidAlice", Club: [CLUB_ALICE] } },
      { id: COACH_BOB, fields: { Email: "bob@club.fr", "Firebase UID": "uidBob", Club: [ID(12)] } },
    ],
    Boxeurs: [
      { id: BOX_ALICE, fields: { Coach: [COACH_ALICE], "Prénom": "Jean Pierre", "Nom du boxeur": "Dupont" } },
      { id: BOX_BOB, fields: { Coach: [COACH_BOB], "Prénom": "Karim", "Nom du boxeur": "Benali" } },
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
    update: async (id, fields) => { calls.push({ op: "update", table: tableName, id, fields }); return { id }; },
    destroy: async (id) => { calls.push({ op: "destroy", table: tableName, id }); return { id }; },
  };
}

const mocks = {
  "firebase-functions/v2/https": { onRequest: (opts, h) => h },
  "firebase-functions/v2/firestore": { onDocumentCreated: (o, h) => h },
  "firebase-functions/v2": { setGlobalOptions: () => {} },
  "firebase-functions/v2/scheduler": { onSchedule: (o, h) => h },
  "firebase-functions": { logger: { error: (...a) => calls.push({ op: "log", a }) } },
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
    }),
    // Document coach piégé : e-mail, fiche Airtable et club d'un autre coach.
    firestore: Object.assign(() => ({
      doc: (p) => ({
        get: async () => ({ exists: true, data: () => ({ email: "victime@club.fr", airtableRecordId: COACH_BOB, clubId: CLUB_PIRATE }) }),
        delete: async () => calls.push({ op: "fs.delete", p }),
      }),
      collection: () => ({ where: () => ({ limit: () => ({ get: async () => ({ empty: true }) }) }) }),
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

  console.log(results.join("\n"));
  const echecs = results.filter((r) => r.startsWith("❌")).length;
  console.log(`\n${results.length - echecs}/${results.length} tests réussis`);
  process.exit(echecs ? 1 : 0);
})();
