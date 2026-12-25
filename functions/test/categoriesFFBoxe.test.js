// Tests de lib/categoriesFFBoxe.js : catégories d'âge et de poids FFBoxe
// 2026/2027, compatibilité de deux boxeurs (aucun réseau).
// Lancement (depuis functions/) : npm test
const assert = require("assert");
const { categorieAge, groupeAge, tranchePoids, libelleCategoriePoids, sontCompatibles } = require("../lib/categoriesFFBoxe");

const results = [];
function test(name, f) {
  try { f(); results.push(`✅ ${name}`); } catch (e) { results.push(`❌ ${name}\n     ${e.message}`); }
}

const tranche = (min, max) => ({ min, max, libelle: max === null ? `${min} kg et plus` : `${min}-${max} kg` });

// ── Catégories d'âge ──

test("catégorie selon l'année de naissance, de 2015 à 2008 et avant", () => {
  const attendu = {
    2015: null, 2014: "Minimes 1", 2013: "Minimes 2", 2012: "Cadets 1", 2011: "Cadets 2",
    2010: "Juniors 1", 2009: "Juniors 2", 2008: "Seniors", 2007: "Seniors", 1985: "Seniors",
  };
  for (const [annee, categorie] of Object.entries(attendu)) {
    // Premier et dernier jour de l'année : seule l'année compte
    assert.strictEqual(categorieAge(`${annee}-01-01`), categorie, annee);
    assert.strictEqual(categorieAge(`${annee}-12-31`), categorie, annee);
  }
});

test("groupe d'âge", () => {
  const attendu = {
    2015: null, 2014: "Minimes", 2013: "Minimes", 2012: "Cadets", 2011: "Cadets",
    2010: "Juniors", 2009: "Juniors", 2008: "Seniors", 1985: "Seniors",
  };
  for (const [annee, groupe] of Object.entries(attendu)) assert.strictEqual(groupeAge(`${annee}-06-15`), groupe, annee);
});

test("date au format JJ/MM/AAAA acceptée ; date vide ou illisible -> null", () => {
  assert.strictEqual(categorieAge("31/12/2009"), "Juniors 2");
  for (const d of ["", null, undefined, "2009", "abc"]) {
    assert.strictEqual(categorieAge(d), null);
    assert.strictEqual(groupeAge(d), null);
  }
});

// ── Tranches de poids ──

test("Homme senior : 80 -> 80-85 ; 79,9 -> 75-80 ; 85 -> 85-90 ; 90 -> 90 kg et plus", () => {
  assert.deepStrictEqual(tranchePoids(80, "Homme", "Seniors"), { min: 80, max: 85, libelle: "80-85 kg" });
  assert.deepStrictEqual(tranchePoids(79.9, "Homme", "Seniors"), { min: 75, max: 80, libelle: "75-80 kg" });
  assert.deepStrictEqual(tranchePoids(85, "Homme", "Seniors"), { min: 85, max: 90, libelle: "85-90 kg" });
  assert.deepStrictEqual(tranchePoids(90, "Homme", "Seniors"), { min: 90, max: null, libelle: "90 kg et plus" });
  assert.deepStrictEqual(tranchePoids(130, "Homme", "Seniors"), tranche(90, null));
});

test("Femme senior 65 kg -> 65-67 ; 80 kg -> 80 kg et plus", () => {
  assert.deepStrictEqual(tranchePoids(65, "Femme", "Seniors"), { min: 65, max: 67, libelle: "65-67 kg" });
  assert.deepStrictEqual(tranchePoids(80, "Femme", "Seniors"), { min: 80, max: null, libelle: "80 kg et plus" });
});

test("Cadet 44 kg -> 44-46 ; Minime 36 kg -> 36-39", () => {
  assert.deepStrictEqual(tranchePoids(44, "Homme", "Cadets"), { min: 44, max: 46, libelle: "44-46 kg" });
  assert.deepStrictEqual(tranchePoids(36, "Homme", "Minimes"), { min: 36, max: 39, libelle: "36-39 kg" });
});

test("poids sous le minimum -> première tranche", () => {
  assert.deepStrictEqual(tranchePoids(30, "Homme", "Minimes"), tranche(36, 39));
  assert.deepStrictEqual(tranchePoids(43.9, "Femme", "Cadets"), tranche(44, 46));
  assert.deepStrictEqual(tranchePoids(40, "Femme", "Juniors"), tranche(45, 48));
  assert.deepStrictEqual(tranchePoids(40, "Homme", "Seniors"), tranche(46, 50));
});

test("tables complètes : chaque borne basse est incluse, la suivante exclue", () => {
  const minimes = [36, 39, 42, 45, 48, 51, 54, 57, 60, 63, 66, 70, 75, 80, 90];
  const cadets = [44, 46, 48, 50, 52, 54, 57, 60, 63, 66, 70, 75, 80, 90];
  const femmes = [45, 48, 51, 54, 57, 60, 63, 65, 67, 70, 75, 80];
  const hommes = [46, 50, 52, 55, 57, 60, 63, 65, 67, 70, 75, 80, 85, 90];
  const tables = [
    ["Minimes", "Homme", minimes], ["Minimes", "Femme", minimes],
    ["Cadets", "Homme", cadets], ["Cadets", "Femme", cadets],
    ["Juniors", "Homme", hommes], ["Juniors", "Femme", femmes],
    ["Seniors", "Homme", hommes], ["Seniors", "Femme", femmes],
  ];
  for (const [groupe, sexe, bornes] of tables) {
    bornes.forEach((min, i) => {
      const max = i + 1 < bornes.length ? bornes[i + 1] : null;
      assert.deepStrictEqual(tranchePoids(min, sexe, groupe), tranche(min, max), `${groupe} ${sexe} ${min}`);
      if (max !== null) assert.deepStrictEqual(tranchePoids(max - 0.1, sexe, groupe), tranche(min, max), `${groupe} ${sexe} ${max - 0.1}`);
    });
  }
});

test("poids non renseigné, sexe ou groupe inconnu -> null", () => {
  for (const p of [0, null, undefined, "", "abc", NaN]) assert.strictEqual(tranchePoids(p, "Homme", "Seniors"), null);
  assert.strictEqual(tranchePoids(70, "", "Seniors"), null);
  assert.strictEqual(tranchePoids(70, "Homme", null), null);
});

// ── Compatibilité ──

const boxeur = (champs) => ({ dateNaissance: "2000-05-10", sexe: "Homme", poids: 81, clubId: "recClubA", ...champs });
// Vérifie les deux sens : A/B et B/A
const compatibles = (a, b) => {
  const r = sontCompatibles(a, b);
  assert.strictEqual(sontCompatibles(b, a), r, "résultat différent selon l'ordre");
  return r;
};

test("même tranche, clubs différents -> compatibles", () => {
  assert.strictEqual(compatibles(boxeur(), boxeur({ clubId: "recClubB", poids: 84.9 })), true);
});

test("même groupe, années différentes (Juniors 1 et Juniors 2) -> compatibles", () => {
  assert.strictEqual(compatibles(boxeur({ dateNaissance: "2010-01-01" }), boxeur({ dateNaissance: "2009-01-01", clubId: "recClubB" })), true);
});

test("même club -> non", () => {
  assert.strictEqual(compatibles(boxeur(), boxeur()), false);
});

test("tranches différentes -> non", () => {
  assert.strictEqual(compatibles(boxeur({ poids: 79.9 }), boxeur({ poids: 80, clubId: "recClubB" })), false);
});

test("Senior et Minime de même poids -> non", () => {
  assert.strictEqual(compatibles(boxeur({ poids: 64 }), boxeur({ poids: 64, dateNaissance: "2014-05-10", clubId: "recClubB" })), false);
});

test("Junior et Senior de même tranche -> non", () => {
  assert.strictEqual(compatibles(boxeur(), boxeur({ dateNaissance: "2009-05-10", clubId: "recClubB" })), false);
});

test("Homme et Femme -> non", () => {
  assert.strictEqual(compatibles(boxeur({ poids: 64 }), boxeur({ poids: 64, sexe: "Femme", clubId: "recClubB" })), false);
});

test("donnée manquante chez les deux boxeurs -> non", () => {
  for (const manque of [{ sexe: "" }, { poids: 0 }, { dateNaissance: "" }, { dateNaissance: "2015-01-01" }]) {
    assert.strictEqual(compatibles(boxeur(manque), boxeur({ ...manque, clubId: "recClubB" })), false, JSON.stringify(manque));
  }
  assert.strictEqual(compatibles(boxeur({ clubId: null }), boxeur({ clubId: "recClubB" })), false);
  assert.strictEqual(compatibles(null, boxeur()), false);
});

// ── Libellé affiché ──

test("libellé : groupe d'âge et tranche de poids", () => {
  const libelle = (dateNaissance, sexe, poids) => libelleCategoriePoids({ dateNaissance, sexe, poids });
  assert.strictEqual(libelle("2000-05-10", "Homme", 80), "Seniors - 80-85 kg");
  assert.strictEqual(libelle("2000-05-10", "Femme", 80), "Seniors - 80 kg et plus");
  assert.strictEqual(libelle("2010-05-10", "Homme", 64), "Juniors - 63-65 kg");
});

test("libellé : null si une donnée manque", () => {
  const complet = { dateNaissance: "2000-05-10", sexe: "Homme", poids: 80 };
  for (const manque of [{ dateNaissance: undefined }, { dateNaissance: "2015-01-01" }, { sexe: "" }, { poids: 0 }, { poids: undefined }]) {
    assert.strictEqual(libelleCategoriePoids({ ...complet, ...manque }), null, JSON.stringify(manque));
  }
});

console.log(results.join("\n"));
const echecs = results.filter((r) => r.startsWith("❌")).length;
console.log(`\n${results.length - echecs}/${results.length} tests réussis (catégories FFBoxe)`);
process.exit(echecs ? 1 : 0);
