// Tests du script scripts/rattrapageTelephones.js, sur de faux Firestore,
// Auth et Airtable (aucun réseau).
// Lancement (depuis functions/) : npm test
const assert = require("assert");
const { traiter } = require("../scripts/rattrapageTelephones.js");

const rec = (n) => "rec" + String(n).padStart(14, "0");

function jeu({ echecSur = null } = {}) {
  const coachs = {
    uidAjour: { telephone: "06 11 11 11 11" },
    uidAEcrire: { telephone: "06 22 22 22 22" },
    uidEfface: { telephone: "" },
    uidFormat: { telephone: "06 ab" },
    uidNonVerifie: { telephone: "06 33 33 33 33" },
    uidSansCompte: { telephone: "06 44 44 44 44" },
    uidSansFiche: { telephone: "06 55 55 55 55" },
    uidDoublon: { telephone: "06 66 66 66 66" },
    uidEchec: { telephone: "06 77 77 77 77" },
  };
  const comptes = {
    uidAjour: { email: "a@club.fr", emailVerified: true },
    uidAEcrire: { email: "b@club.fr", emailVerified: true },
    uidEfface: { email: "c@club.fr", emailVerified: true },
    uidFormat: { email: "d@club.fr", emailVerified: true },
    uidNonVerifie: { email: "e@club.fr", emailVerified: false },
    uidSansFiche: { email: "f@club.fr", emailVerified: true },
    uidDoublon: { email: "g@club.fr", emailVerified: true },
    uidEchec: { email: "h@club.fr", emailVerified: true },
  };
  const fiches = [
    { id: rec(1), fields: { "Firebase UID": "uidAjour", Email: "a@club.fr", "Téléphone": "06 11 11 11 11" } },
    { id: rec(2), fields: { "Firebase UID": "uidAEcrire", Email: "b@club.fr", "Téléphone": "01 00 00 00 00" } },
    { id: rec(3), fields: { "Firebase UID": "uidEfface", Email: "c@club.fr", "Téléphone": "01 00 00 00 00" } },
    { id: rec(4), fields: { "Firebase UID": "uidFormat", Email: "d@club.fr" } },
    { id: rec(5), fields: { "Firebase UID": "uidNonVerifie", Email: "e@club.fr" } },
    { id: rec(6), fields: { "Firebase UID": "uidDoublon", Email: "x@club.fr" } },
    { id: rec(7), fields: { "Firebase UID": "uidDoublon", Email: "y@club.fr" } },
    { id: rec(8), fields: { "Firebase UID": "uidEchec", Email: "h@club.fr" } },
  ];
  const ecritures = [];
  const versions = [];
  const firestore = {
    collection: () => ({ get: async () => ({ forEach: (f) => Object.entries(coachs).forEach(([id, d]) => f({ id, get: (k) => d[k] })) }) }),
    doc: (p) => ({ set: async () => { versions.push(p); } }),
  };
  const auth = {
    getUsers: async (ids) => ({ users: ids.filter(({ uid }) => comptes[uid]).map(({ uid }) => ({ uid, ...comptes[uid] })) }),
  };
  const base = () => ({
    select: () => ({ all: async () => fiches }),
    update: async (id, fields) => {
      if (id === echecSur) throw new Error(`refusé : ${JSON.stringify(fields)}`);
      ecritures.push([id, fields]);
    },
  });
  return { firestore, auth, base, ecritures, versions, coachs, comptes };
}

const results = [];
async function test(name, f) {
  try { await f(); results.push(`✅ ${name}`); } catch (e) { results.push(`❌ ${name}\n     ${e.message}`); }
}

(async () => {
  const pause = async () => {};

  await test("essai à blanc : compte les fiches à mettre à jour, n'écrit rien", async () => {
    const j = jeu();
    const lignes = [];
    const b = await traiter({ ...j, log: (l) => lignes.push(l), pause });
    assert.strictEqual(j.ecritures.length, 0);
    assert.strictEqual(j.versions.length, 0);
    assert.strictEqual(b.aMettreAJour, 3); // uidAEcrire, uidEfface, uidEchec
    assert.strictEqual(b.dejaAJour, 1);
    assert.strictEqual(b.formatInvalide, 1);
    assert.strictEqual(b.compteAbsentOuNonVerifie, 2);
    assert.strictEqual(b.sansFiche, 1);
    assert.strictEqual(b.fichesAmbigues, 1);
    assert.ok(lignes[0].includes("ESSAI À BLANC"));
  });
  await test("--apply : seules les fiches à corriger sont écrites, cache invalidé", async () => {
    const j = jeu();
    const b = await traiter({ ...j, apply: true, log: () => {}, pause });
    assert.deepStrictEqual(j.ecritures, [
      [rec(2), { "Téléphone": "06 22 22 22 22" }],
      [rec(3), { "Téléphone": null }],
      [rec(8), { "Téléphone": "06 77 77 77 77" }],
    ]);
    assert.strictEqual(b.misAJour, 3);
    assert.deepStrictEqual(j.versions, ["versionsFicheCoach/uidAEcrire", "versionsFicheCoach/uidEfface", "versionsFicheCoach/uidEchec"]);
  });
  await test("une erreur Airtable est comptée, les autres fiches sont traitées", async () => {
    const j = jeu({ echecSur: rec(2) });
    const b = await traiter({ ...j, apply: true, log: () => {}, pause });
    assert.strictEqual(b.erreurs, 1);
    assert.strictEqual(b.misAJour, 2);
  });
  await test("aucun numéro, e-mail ni uid dans ce qui est affiché (même en cas d'erreur)", async () => {
    const j = jeu({ echecSur: rec(2) });
    const lignes = [];
    await traiter({ ...j, apply: true, log: (l) => lignes.push(l), pause });
    const sortie = lignes.join("\n");
    for (const [uid, d] of Object.entries(j.coachs)) {
      assert.ok(!sortie.includes(uid), uid);
      if (d.telephone) assert.ok(!sortie.includes(d.telephone), "numéro affiché");
    }
    for (const c of Object.values(j.comptes)) assert.ok(!sortie.includes(c.email), "e-mail affiché");
    assert.ok(!/rec\d{14}/.test(sortie), "identifiant de fiche affiché");
  });
  await test("--apply : au plus 4 écritures par seconde (pause entre deux écritures)", async () => {
    const j = jeu();
    const pauses = [];
    await traiter({ ...j, apply: true, log: () => {}, pause: async (ms) => { pauses.push(ms); } });
    assert.strictEqual(pauses.length, 3);
    assert.ok(pauses.every((ms) => ms >= 250));
  });

  console.log(results.join("\n"));
  const echecs = results.filter((r) => r.startsWith("❌")).length;
  console.log(`\n${results.length - echecs}/${results.length} tests réussis (script rattrapageTelephones)`);
  process.exit(echecs ? 1 : 0);
})();
