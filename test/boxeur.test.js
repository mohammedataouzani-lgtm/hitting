// Tests de app/utils/boxeur.js : prénom et nom gardés séparés, jamais redécoupés ;
// nom de famille en majuscules, prénom avec majuscule après espace et trait d'union.
// Lancement (depuis la racine) : npm test
const assert = require("assert");
const { nettoyer, nomEnMajuscules, prenomFormate, nomComplet, nomsDuBoxeur, nomsPourEnvoi } = require("../app/utils/boxeur");

const results = [];
function test(name, f) {
  try { f(); results.push(`✅ ${name}`); } catch (e) { results.push(`❌ ${name}\n     ${e.message}`); }
}

// Aller-retour complet : réponse du serveur → carte → préremplissage / envoi.
const allerRetour = (prenom, nom) => nomsPourEnvoi(nomsDuBoxeur(prenom, nom));

// ── Prénom et nom séparés ──

test("prénom composé : « Jean Pierre » reste le prénom", () => {
  const carte = nomsDuBoxeur("Jean Pierre", "Dupont");
  assert.deepStrictEqual(carte, { prenom: "Jean Pierre", nomFamille: "DUPONT", nom: "Jean Pierre DUPONT" });
  assert.deepStrictEqual(allerRetour("Jean Pierre", "Dupont"), { prenom: "Jean Pierre", nom: "DUPONT" });
});

test("nom composé : « Ben Ali » reste le nom", () => {
  assert.strictEqual(nomsDuBoxeur("Karim", "Ben Ali").nom, "Karim BEN ALI");
  assert.deepStrictEqual(allerRetour("Karim", "Ben Ali"), { prenom: "Karim", nom: "BEN ALI" });
});

test("prénom et nom composés", () => {
  assert.strictEqual(nomsDuBoxeur("Marie Claire", "De La Cruz").nom, "Marie Claire DE LA CRUZ");
  assert.deepStrictEqual(allerRetour("Marie Claire", "De La Cruz"), { prenom: "Marie Claire", nom: "DE LA CRUZ" });
});

test("trait d'union : « Jean-Pierre » intact", () => {
  assert.deepStrictEqual(allerRetour("Jean-Pierre", "Martin-Durand"), { prenom: "Jean-Pierre", nom: "MARTIN-DURAND" });
  assert.strictEqual(nomComplet("Jean-Pierre", "Martin-Durand"), "Jean-Pierre Martin-Durand");
});

test("espaces en trop : retirés aux bords, ramenés à un seul au milieu", () => {
  assert.strictEqual(nettoyer("  Jean   Pierre  "), "Jean Pierre");
  assert.deepStrictEqual(nomsDuBoxeur("  jean   pierre ", " dupont  "), { prenom: "Jean Pierre", nomFamille: "DUPONT", nom: "Jean Pierre DUPONT" });
  assert.deepStrictEqual(allerRetour("  Jean   Pierre ", " Dupont  "), { prenom: "Jean Pierre", nom: "DUPONT" });
});

test("champ vide : pas d'espace parasite, ni « undefined » ni « null »", () => {
  assert.deepStrictEqual(nomsDuBoxeur("", "Dupont"), { prenom: "", nomFamille: "DUPONT", nom: "DUPONT" });
  assert.deepStrictEqual(nomsDuBoxeur("Jean", ""), { prenom: "Jean", nomFamille: "", nom: "Jean" });
  assert.deepStrictEqual(nomsDuBoxeur(undefined, null), { prenom: "", nomFamille: "", nom: "" });
  assert.deepStrictEqual(allerRetour("", ""), { prenom: "", nom: "" });
  assert.strictEqual(nomEnMajuscules(""), "");
  assert.strictEqual(prenomFormate(null), "");
  assert.strictEqual(prenomFormate("   "), "");
});

test("objet sans prénom ni nomFamille : rien n'est redécoupé ni mis en forme", () => {
  assert.deepStrictEqual(nomsPourEnvoi({ nom: "Jean Pierre Dupont" }), { prenom: "", nom: "Jean Pierre Dupont" });
  assert.deepStrictEqual(nomsPourEnvoi({ nom: "  jean  dupont " }), { prenom: "", nom: "jean dupont" });
  assert.deepStrictEqual(nomsPourEnvoi(null), { prenom: "", nom: "" });
});

// ── Mise en forme ──

test("nom en majuscules, accents conservés (é, è, ç, œ, ï)", () => {
  assert.strictEqual(nomEnMajuscules("lefèvre"), "LEFÈVRE");
  assert.strictEqual(nomEnMajuscules("françois"), "FRANÇOIS");
  assert.strictEqual(nomEnMajuscules("cœur"), "CŒUR");
  assert.strictEqual(nomEnMajuscules("héloïse"), "HÉLOÏSE");
});

test("prénom : accents en première lettre (é, ç, œ)", () => {
  assert.strictEqual(prenomFormate("éloïse"), "Éloïse");
  assert.strictEqual(prenomFormate("çelik"), "Çelik");
  assert.strictEqual(prenomFormate("œdipe"), "Œdipe");
  assert.strictEqual(prenomFormate("jean-éric"), "Jean-Éric");
});

test("prénom : majuscule après chaque espace et trait d'union, reste inchangé", () => {
  assert.strictEqual(prenomFormate("jean-pierre"), "Jean-Pierre");
  assert.strictEqual(prenomFormate("marie claire"), "Marie Claire");
  assert.strictEqual(prenomFormate("anne-marie louise"), "Anne-Marie Louise");
  assert.strictEqual(prenomFormate("mcKenzie"), "McKenzie"); // le reste n'est pas abaissé
  assert.strictEqual(prenomFormate("jean--paul"), "Jean--Paul");
  assert.strictEqual(prenomFormate("-jean"), "-Jean");
});

test("nom avec tiret et espaces en trop", () => {
  assert.strictEqual(nomEnMajuscules("  martin-durand  "), "MARTIN-DURAND");
  assert.strictEqual(nomEnMajuscules("de   la  cruz"), "DE LA CRUZ");
});

test("déjà en majuscules : inchangé", () => {
  assert.strictEqual(nomEnMajuscules("DUPONT"), "DUPONT");
  assert.strictEqual(prenomFormate("JEAN"), "JEAN");
  assert.strictEqual(prenomFormate("Jean-Pierre"), "Jean-Pierre");
  assert.deepStrictEqual(nomsDuBoxeur("JEAN-PIERRE", "LEFÈVRE"), { prenom: "JEAN-PIERRE", nomFamille: "LEFÈVRE", nom: "JEAN-PIERRE LEFÈVRE" });
});

test("double application : le résultat ne change pas", () => {
  const cas = [["jean-pierre", "lefèvre"], ["  éloïse ", " de  la cruz"], ["marie claire", "cœur"], ["", ""], ["JEAN", "dupont"]];
  for (const [p, n] of cas) {
    const une = nomsDuBoxeur(p, n);
    const deux = nomsDuBoxeur(une.prenom, une.nomFamille);
    assert.deepStrictEqual(deux, une);
    assert.strictEqual(prenomFormate(prenomFormate(p)), prenomFormate(p));
    assert.strictEqual(nomEnMajuscules(nomEnMajuscules(n)), nomEnMajuscules(n));
    assert.deepStrictEqual(nomsPourEnvoi(une), { prenom: une.prenom, nom: une.nomFamille });
  }
});

console.log(results.join("\n"));
const echecs = results.filter((r) => r.startsWith("❌")).length;
console.log(`\n${results.length - echecs}/${results.length} tests réussis (boxeur)`);
process.exit(echecs ? 1 : 0);
