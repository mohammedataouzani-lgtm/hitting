// Tests de lib/adversaires.js : lecture des boxeurs validés et calcul des
// adversaires, sur une fausse table Airtable (aucun réseau).
// Lancement (depuis functions/) : npm test
const assert = require("assert");
const { lireBoxeursValides, adversairesDe } = require("../lib/adversaires");

const results = [];
async function test(name, f) {
  try { await f(); results.push(`✅ ${name}`); } catch (e) { results.push(`❌ ${name}\n     ${e.message}`); }
}

const fiche = (id, champs = {}) => ({
  id,
  fields: {
    "statut validation": "Validé", "Prénom": "Karim", "Nom du boxeur": "Benali", Sexe: "Homme",
    "Date de naissance": "2000-05-10", Poids: 81,
    "Liaison vers Club": [`club-${id}`], "Nom du club (from Liaison vers Club)": [`Club ${id}`],
    Coach: [`coach-${id}`], "Email du coach ": [`${id}@club.fr`],
    "Photo du boxeur": [{ url: `https://photo/${id}` }], Palmares: "3V-2D-1N (0KO)",
    ...champs,
  },
});
// La fausse table ignore le filtre : le contrôle exact du statut doit suffire
const lectures = [];
const fausseBase = (records) => (table) => ({ select: (opts) => ({ all: async () => { lectures.push({ table, opts }); return records; } }) });
const adversairesAvec = async (champs, champsMoi = {}) => {
  const boxeurs = await lireBoxeursValides(fausseBase([fiche("moi", champsMoi), fiche("adv", champs)]));
  return adversairesDe(boxeurs.find((b) => b.id === "moi"), boxeurs);
};

(async () => {
  await test("une seule lecture, filtrée sur « Validé » ; un autre statut est écarté", async () => {
    lectures.length = 0;
    const boxeurs = await lireBoxeursValides(fausseBase([fiche("a"), fiche("b", { "statut validation": undefined }), fiche("c", { "statut validation": "Refusé" })]));
    assert.deepStrictEqual(boxeurs.map((b) => b.id), ["a"]);
    assert.strictEqual(lectures.length, 1);
    assert.strictEqual(lectures[0].table, "Boxeurs");
    assert.strictEqual(lectures[0].opts.filterByFormula, '{statut validation} = "Validé"');
    assert.ok(lectures[0].opts.fields.includes("Email du coach "));
  });

  await test("adversaire compatible : données affichées, sans date de naissance", async () => {
    assert.deepStrictEqual(await adversairesAvec({ "Prénom": " Jean Pierre ", "Nom du boxeur": "Dupont " }), [{
      id: "adv", nomComplet: "Jean Pierre Dupont", sexe: "Homme", poids: 81, clubId: "club-adv", clubNom: "Club adv",
      coachIds: ["coach-adv"], emailCoach: "adv@club.fr", photoUrl: "https://photo/adv", palmares: "3V-2D-1N (0KO)",
      categoriePoids: "Seniors - 80-85 kg",
    }]);
  });

  await test("libellé de catégorie : groupe d'âge et tranche", async () => {
    const libelle = async (champs) => (await adversairesAvec(champs, champs))[0].categoriePoids;
    assert.strictEqual(await libelle({ Poids: 95 }), "Seniors - 90 kg et plus");
    assert.strictEqual(await libelle({ "Date de naissance": "2011-01-01", Poids: 52 }), "Cadets - 52-54 kg");
  });

  await test("exclus : autre sexe, âge ou tranche, même club, même coach", async () => {
    for (const champs of [{ Sexe: "Femme" }, { "Date de naissance": "2009-01-01" }, { Poids: 79 }, { "Liaison vers Club": ["club-moi"] }, { Coach: ["coach-moi"] }]) {
      assert.deepStrictEqual(await adversairesAvec(champs), [], JSON.stringify(champs));
    }
  });

  await test("exclus : sans coach, sans e-mail de coach, sans nom", async () => {
    for (const champs of [{ Coach: undefined }, { "Email du coach ": undefined }, { "Email du coach ": [""] }, { "Prénom": " ", "Nom du boxeur": undefined }]) {
      assert.deepStrictEqual(await adversairesAvec(champs), [], JSON.stringify(champs));
    }
  });

  await test("donnée manquante, chez l'adversaire comme chez mon boxeur → aucun adversaire", async () => {
    for (const champs of [{ Sexe: undefined }, { "Date de naissance": undefined }, { "Date de naissance": "2015-01-01" }, { Poids: undefined }, { Poids: 0 }, { "Liaison vers Club": undefined }]) {
      assert.deepStrictEqual(await adversairesAvec(champs), [], `adversaire ${JSON.stringify(champs)}`);
      assert.deepStrictEqual(await adversairesAvec({}, champs), [], `moi ${JSON.stringify(champs)}`);
    }
  });

  await test("sans photo ni palmarès : adversaire proposé quand même", async () => {
    const [a] = await adversairesAvec({ "Photo du boxeur": undefined, Palmares: undefined });
    assert.strictEqual(a.photoUrl, null);
    assert.strictEqual(a.palmares, "");
  });

  console.log(results.join("\n"));
  const echecs = results.filter((r) => r.startsWith("❌")).length;
  console.log(`\n${results.length - echecs}/${results.length} tests réussis (adversaires)`);
  process.exit(echecs ? 1 : 0);
})();
