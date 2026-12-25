// Tests du poids d'un boxeur : validation (app et serveur, mêmes règles) et affichage.
// Lancement (depuis la racine) : npm test
const assert = require("assert");
const app = require("../app/utils/poids");
const serveur = require("../functions/lib/poids");

const results = [];
function test(name, f) {
  try { f(); results.push(`✅ ${name}`); } catch (e) { results.push(`❌ ${name}\n     ${e.message}`); }
}

for (const [nom, { lirePoids }] of [["app", app], ["serveur", serveur]]) {
  test(`${nom} : virgule ou point, une décimale au maximum, bornes incluses`, () => {
    const cas = [["80", 80], ["80,5", 80.5], ["80.5", 80.5], [" 80 ", 80], [80.5, 80.5], ["30", 30], ["200", 200], ["200,0", 200]];
    for (const [saisie, attendu] of cas) assert.strictEqual(lirePoids(saisie), attendu, String(saisie));
  });
  test(`${nom} : valeurs refusées`, () => {
    const refus = ["", " ", "29,9", "200,1", "0", "-80", "80,55", 80.55, "80,", ",5", "1e2", "80 kg", "abc", "8 0", "80,5,1", null, undefined, NaN, Infinity, true, [80], {}];
    for (const saisie of refus) assert.strictEqual(lirePoids(saisie), null, JSON.stringify(saisie));
  });
}

test("app et serveur : même message", () => {
  assert.strictEqual(app.MESSAGE_POIDS, serveur.MESSAGE_POIDS);
  assert.ok(app.MESSAGE_POIDS.includes("entre 30 et 200 kg"));
});

test("affichage et préremplissage", () => {
  assert.deepStrictEqual([80, 80.5, 0, undefined].map(app.texteKg), ["80 kg", "80,5 kg", "—", "—"]);
  assert.deepStrictEqual(["80 kg", "80,5 kg", "—", undefined].map(app.saisieDepuisKg), ["80", "80,5", "", ""]);
});

console.log(results.join("\n"));
const echecs = results.filter((r) => r.startsWith("❌")).length;
console.log(`\n${results.length - echecs}/${results.length} tests réussis (poids)`);
process.exit(echecs ? 1 : 0);
