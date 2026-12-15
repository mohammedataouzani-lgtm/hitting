// Tests du script scripts/migrationDemandesCoach.js, sur un faux Airtable
// (aucun réseau).
// Lancement (depuis functions/) : npm test
const assert = require("assert");
const { traiter } = require("../scripts/migrationDemandesCoach.js");

const rec = (n) => "rec" + String(n).padStart(14, "0");
const ALICE = rec(1), BOB = rec(2), DOUBLON1 = rec(3), DOUBLON2 = rec(4), CAROLE = rec(5);

function jeu({ echecSurLot = null, nombreEnPlus = 0 } = {}) {
  const coachs = [
    { id: ALICE, fields: { Email: " Alice@Club.fr " } },
    { id: BOB, fields: { Email: "bob@club.fr" } },
    { id: DOUBLON1, fields: { Email: "doublon@club.fr" } },
    { id: DOUBLON2, fields: { Email: "DOUBLON@club.fr" } },
    { id: CAROLE, fields: { Email: "carole@club.fr" } },
    { id: rec(6), fields: {} },
  ];
  const demandes = [
    // Deux côtés à relier
    { id: rec(100), fields: { "Email Coach 1": "alice@club.fr", "Email coach 2": "BOB@club.fr" } },
    // Déjà reliée des deux côtés
    { id: rec(101), fields: { "Email Coach 1": "alice@club.fr", "Email coach 2": "bob@club.fr", "Coach demandeur": [ALICE], "Coach destinataire": [BOB] } },
    // Demandeur relié à une autre fiche que son e-mail : non modifié ; destinataire à relier
    { id: rec(102), fields: { "Email Coach 1": "alice@club.fr", "Email coach 2": "carole@club.fr", "Coach demandeur": [CAROLE] } },
    // E-mail sans fiche, e-mail porté par deux fiches
    { id: rec(103), fields: { "Email Coach 1": "parti@club.fr", "Email coach 2": "doublon@club.fr" } },
    // Sans e-mail destinataire
    { id: rec(104), fields: { "Email Coach 1": "bob@club.fr" } },
  ];
  for (let n = 0; n < nombreEnPlus; n++) {
    demandes.push({ id: rec(1000 + n), fields: { "Email Coach 1": "alice@club.fr", "Email coach 2": "bob@club.fr" } });
  }
  const resultats = [
    { id: rec(200), fields: { "UID coach A": ["uidAlice"], "UID coach B": ["uidBob"] } },
    { id: rec(201), fields: { "UID coach A": ["uidAlice"] } },
  ];
  const lots = [];
  const lectures = [];
  const base = (table) => ({
    select: (opts) => ({
      all: async () => {
        lectures.push([table, opts]);
        return { Coach: coachs, Demandedematch: demandes, "Résultats": resultats }[table];
      },
    }),
    update: async (lot) => {
      if (table !== "Demandedematch") throw new Error("mauvaise table");
      if (lots.length === echecSurLot) { lots.push(null); throw new Error(`refusé : ${JSON.stringify(lot)}`); }
      lots.push(lot);
      return lot;
    },
  });
  return { base, lots, lectures, coachs, demandes };
}

const results = [];
async function test(name, f) {
  try { await f(); results.push(`✅ ${name}`); } catch (e) { results.push(`❌ ${name}\n     ${e.message}`); }
}

(async () => {
  const pause = async () => {};

  await test("essai à blanc : compte les liens à remplir, n'écrit rien", async () => {
    const j = jeu();
    const lignes = [];
    const b = await traiter({ ...j, log: (l) => lignes.push(l), pause });
    assert.strictEqual(j.lots.length, 0);
    assert.strictEqual(b.demandes, 5);
    assert.strictEqual(b.dejaReliees, 1);
    assert.deepStrictEqual(b.aRelier, { demandeur: 2, destinataire: 2 }); // 100 (×2), 102 (dest.), 104 (dem.)
    assert.strictEqual(b.emailSansFiche, 1);
    assert.strictEqual(b.emailAmbigu, 1);
    assert.strictEqual(b.sansEmail, 1);
    assert.strictEqual(b.lienDifferentDeEmail, 1);
    assert.strictEqual(b.demandesAModifier, 3);
    assert.deepStrictEqual(b.resultatsSansUid, { A: 0, B: 1 });
    assert.ok(lignes[0].includes("ESSAI À BLANC"));
  });
  await test("--apply : seuls les liens vides et sûrs sont remplis", async () => {
    const j = jeu();
    const b = await traiter({ ...j, apply: true, log: () => {}, pause });
    assert.deepStrictEqual(j.lots, [[
      { id: rec(100), fields: { "Coach demandeur": [ALICE], "Coach destinataire": [BOB] } },
      { id: rec(102), fields: { "Coach destinataire": [CAROLE] } },
      { id: rec(104), fields: { "Coach demandeur": [BOB] } },
    ]]);
    assert.strictEqual(b.demandesModifiees, 3);
    assert.strictEqual(b.erreurs, 0);
  });
  await test("lectures limitées aux champs utiles, aucune écriture hors Demandedematch", async () => {
    const j = jeu();
    await traiter({ ...j, apply: true, log: () => {}, pause });
    const champs = Object.fromEntries(j.lectures.map(([t, o]) => [t, o.fields]));
    assert.deepStrictEqual(champs.Coach, ["Email"]);
    assert.deepStrictEqual(champs.Demandedematch.slice().sort(), ["Coach demandeur", "Coach destinataire", "Email Coach 1", "Email coach 2"]);
    assert.deepStrictEqual(champs["Résultats"].slice().sort(), ["UID coach A", "UID coach B"]);
  });
  await test("--apply : lots de 10 au plus, pause entre deux lots ; une erreur compte son lot, les autres passent", async () => {
    const j = jeu({ nombreEnPlus: 22, echecSurLot: 1 }); // 3 + 22 = 25 demandes à modifier
    const pauses = [];
    const b = await traiter({ ...j, apply: true, log: () => {}, pause: async (ms) => { pauses.push(ms); } });
    assert.deepStrictEqual(j.lots.map((l) => (l ? l.length : "échec")), [10, "échec", 5]);
    assert.strictEqual(b.demandesModifiees, 15);
    assert.strictEqual(b.erreurs, 10);
    assert.strictEqual(pauses.length, 3);
    assert.ok(pauses.every((ms) => ms >= 250));
  });
  await test("aucun e-mail ni identifiant dans ce qui est affiché (même en cas d'erreur)", async () => {
    const j = jeu({ echecSurLot: 0 });
    const lignes = [];
    await traiter({ ...j, apply: true, log: (l) => lignes.push(l), pause });
    const sortie = lignes.join("\n").toLowerCase();
    assert.ok(!sortie.includes("@"), "e-mail affiché");
    assert.ok(!/rec\d{14}/.test(sortie), "identifiant de fiche affiché");
    assert.ok(!sortie.includes("uidalice") && !sortie.includes("uidbob"), "uid affiché");
  });

  console.log(results.join("\n"));
  const echecs = results.filter((r) => r.startsWith("❌")).length;
  console.log(`\n${results.length - echecs}/${results.length} tests réussis (script migrationDemandesCoach)`);
  process.exit(echecs ? 1 : 0);
})();
