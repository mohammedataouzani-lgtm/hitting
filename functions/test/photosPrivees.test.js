// Tests du script scripts/photosPrivees.js, sur un faux bucket (aucun réseau).
// Lancement (depuis functions/) : npm test
const assert = require("assert");
const { traiter } = require("../scripts/photosPrivees.js");

function fauxBucket({ fichiers, uniforme = false, bindings = [], echecSur = null }) {
  const appels = [];
  const fichier = (f) => ({
    name: f.nom,
    metadata: { timeCreated: f.cree },
    acl: {
      get: async ({ entity }) => {
        if (entity !== "allUsers" || !f.public) { const e = new Error("Not Found"); e.code = 404; throw e; }
        return [{ entity: "allUsers", role: "READER" }];
      },
    },
    makePrivate: async () => {
      if (echecSur === f.nom) { const e = new Error("refusé"); e.code = 403; throw e; }
      appels.push(f.nom); f.public = false;
    },
  });
  return {
    appels,
    getMetadata: async () => [{ iamConfiguration: { uniformBucketLevelAccess: { enabled: uniforme } } }],
    iam: { getPolicy: async () => [{ bindings }] },
    getFiles: async ({ prefix }) => [fichiers.filter((f) => f.nom.startsWith(prefix)).map(fichier)],
  };
}

const jeu = () => [
  { nom: "licences/uidA_1.jpg", public: true, cree: "2026-10-01T10:00:00Z" },
  { nom: "licences/uidB_2.jpg", public: false, cree: "2026-11-01T10:00:00Z" },
  { nom: "boxeurs/uidA_3.jpg", public: true, cree: "2026-12-01T10:00:00Z" },
  { nom: "avatars/uidA.jpg", public: true, cree: "2026-12-02T10:00:00Z" },
  { nom: "evenements/x.jpg", public: true, cree: "2026-12-03T10:00:00Z" },
];

const results = [];
async function test(nom, f) {
  try { await f(); results.push(`✅ ${nom}`); } catch (e) { results.push(`❌ ${nom}\n     ${e.message}`); }
}

(async () => {
  await test("essai à blanc : compte les fichiers publics, ne modifie rien", async () => {
    const bucket = fauxBucket({ fichiers: jeu() });
    const lignes = [];
    const bilan = await traiter(bucket, { log: (l) => lignes.push(l) });
    assert.deepStrictEqual(bucket.appels, []);
    assert.strictEqual(bilan.dossiers["licences/"].total, 2);
    assert.strictEqual(bilan.dossiers["licences/"].publics, 1);
    assert.strictEqual(bilan.dossiers["boxeurs/"].publics, 1);
    assert.ok(lignes[0].includes("ESSAI À BLANC"));
  });
  await test("--apply : seuls les fichiers publics de licences/ et boxeurs/ passent en privé", async () => {
    const bucket = fauxBucket({ fichiers: jeu() });
    const bilan = await traiter(bucket, { apply: true, log: () => {} });
    assert.deepStrictEqual(bucket.appels.sort(), ["boxeurs/uidA_3.jpg", "licences/uidA_1.jpg"]);
    assert.strictEqual(bilan.dossiers["licences/"].rendusPrives, 1);
    assert.strictEqual(bilan.erreurs, 0);
  });
  await test("aucun nom de fichier (uid) dans ce qui est affiché", async () => {
    const lignes = [];
    await traiter(fauxBucket({ fichiers: jeu() }), { apply: true, log: (l) => lignes.push(l) });
    assert.ok(!lignes.join("\n").includes("uid"), lignes.join("\n"));
  });
  await test("une erreur sur un fichier est comptée, les autres sont traités", async () => {
    const bucket = fauxBucket({ fichiers: jeu(), echecSur: "licences/uidA_1.jpg" });
    const bilan = await traiter(bucket, { apply: true, log: () => {} });
    assert.strictEqual(bilan.erreurs, 1);
    assert.deepStrictEqual(bucket.appels, ["boxeurs/uidA_3.jpg"]);
  });
  await test("bucket public par l'IAM → signalé", async () => {
    const lignes = [];
    const bilan = await traiter(fauxBucket({ fichiers: jeu(), bindings: [{ role: "roles/storage.objectViewer", members: ["allUsers"] }] }), { log: (l) => lignes.push(l) });
    assert.strictEqual(bilan.publicsBucket.length, 1);
    assert.ok(lignes.some((l) => l.includes("Le bucket entier est public")));
  });
  await test("accès uniforme au niveau du bucket → rien à faire fichier par fichier", async () => {
    const bucket = fauxBucket({ fichiers: jeu(), uniforme: true });
    const bilan = await traiter(bucket, { apply: true, log: () => {} });
    assert.deepStrictEqual(bucket.appels, []);
    assert.deepStrictEqual(bilan.dossiers, {});
  });

  console.log(results.join("\n"));
  const echecs = results.filter((r) => r.startsWith("❌")).length;
  console.log(`\n${results.length - echecs}/${results.length} tests réussis (script photosPrivees)`);
  process.exit(echecs ? 1 : 0);
})();
