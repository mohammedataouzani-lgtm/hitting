// Tests du script scripts/changerClubCoach.js, sur de faux Firestore, Auth
// et Airtable en mémoire (aucun réseau).
// Lancement (depuis functions/) : npm test
const assert = require("assert");
const { traiter, lireArgument } = require("../scripts/changerClubCoach.js");

const rec = (n) => "rec" + String(n).padStart(14, "0");
const UID = "uidCoachTest123456";
const AUTRE_UID = "uidAutreCoach98765";
const FICHE = rec(1);
const AUTRE_FICHE = rec(2);
const WASS = rec(10);   // nouveau club
const BOXE = rec(20);   // ancien club (Firestore)
const EMAIL = "coach@exemple.fr";
const TEL = "06 12 34 56 78";

// ── Faux Firestore : documents par chemin, journal des écritures ──
function fauxFirestore(docs, { avantTransaction = null } = {}) {
  const ecritures = [];
  const snap = (path) => {
    const d = docs[path];
    return { id: path.split("/").pop(), exists: d !== undefined, get: (k) => (d ? d[k] : undefined), data: () => d };
  };
  const ref = (path) => ({
    path,
    get: async () => snap(path),
    set: async (v) => { ecritures.push(["set", path, v]); docs[path] = { ...v }; },
  });
  const query = (coll, champ, valeur) => {
    const q = {
      estQuery: true,
      limit: () => q,
      get: async () => ({
        docs: Object.keys(docs)
          .filter((p) => p.startsWith(`${coll}/`) && p.split("/").length === 2 && docs[p] && docs[p][champ] === valeur)
          .map(snap),
      }),
    };
    return q;
  };
  return {
    docs, ecritures,
    doc: ref,
    collection: (coll) => ({ where: (champ, _op, valeur) => query(coll, champ, valeur) }),
    runTransaction: async (fn) => {
      if (avantTransaction) avantTransaction(docs);
      const enAttente = [];
      const tx = {
        get: (x) => (x.estQuery ? x.get() : x.get()),
        set: (r, v) => { enAttente.push(["set", r.path, v]); },
        update: (r, v) => { enAttente.push(["update", r.path, v]); },
        delete: (r) => { enAttente.push(["delete", r.path]); },
      };
      await fn(tx);
      for (const [op, path, v] of enAttente) {
        ecritures.push(v === undefined ? [op, path] : [op, path, v]);
        if (op === "set") docs[path] = { ...v };
        else if (op === "update") docs[path] = { ...docs[path], ...v };
        else delete docs[path];
      }
    },
  };
}

// ── Faux Airtable : fiches Coach et Club, lien inverse Club.Coach tenu à jour ──
function fauxAirtable({ fiches, clubs, echecUpdate = false }) {
  const ecritures = [];
  const base = (table) => ({
    select: (opts) => ({
      all: async () => {
        if (table === "Coach") return fiches;
        if (table === "Club") {
          const m = /RECORD_ID\(\) = "(rec[A-Za-z0-9]{14})"/.exec(opts.filterByFormula || "");
          return m && clubs[m[1]] ? [{ id: m[1], fields: clubs[m[1]] }] : [];
        }
        throw new Error(`table inattendue ${table}`);
      },
    }),
    update: async (id, fields) => {
      if (echecUpdate) { const e = new Error("refusé"); e.statusCode = 422; throw e; }
      ecritures.push([table, id, fields]);
      const fiche = fiches.find((f) => f.id === id);
      for (const ancien of fiche.fields.Club || []) {
        if (clubs[ancien]) clubs[ancien].Coach = (clubs[ancien].Coach || []).filter((x) => x !== id);
      }
      fiche.fields.Club = fields.Club;
      for (const nouveau of fields.Club) clubs[nouveau].Coach = [...new Set([...(clubs[nouveau].Coach || []), id])];
    },
  });
  return { base, ecritures };
}

// Situation de départ : Firestore dit BOXE 85, Airtable dit Club de Wass
// (changé à la main), verrou clubClaims sur BOXE 85.
function jeu({ docs = {}, fiches, clubs = {}, comptes, echecUpdate, avantTransaction } = {}) {
  const firestore = fauxFirestore({
    [`coaches/${UID}`]: { clubId: BOXE, clubName: "BOXE 85", firstName: "Wassila", lastName: "SCOTT", email: EMAIL, telephone: TEL },
    [`clubClaims/${BOXE}`]: { uid: UID, createdAt: "2026-12-12T17:27:00.000Z" },
    ...docs,
  }, { avantTransaction });
  const airtable = fauxAirtable({
    fiches: fiches || [{ id: FICHE, fields: { "Firebase UID": UID, Club: [WASS] } }],
    clubs: { [WASS]: { "Nom du club": "Club de Wass", Coach: [FICHE] }, [BOXE]: { "Nom du club": "BOXE 85", Coach: [] }, ...clubs },
    echecUpdate,
  });
  const lesComptes = comptes || { [UID]: { email: EMAIL } };
  const auth = {
    getUser: async (uid) => {
      if (!lesComptes[uid]) { const e = new Error("absent"); e.code = "auth/user-not-found"; throw e; }
      return { uid, ...lesComptes[uid] };
    },
  };
  const lignes = [];
  const lancer = (opts = {}) => traiter({
    firestore, auth, base: airtable.base, uid: UID, clubId: WASS, log: (l) => lignes.push(l), ...opts,
  });
  return { firestore, airtable, lignes, lancer };
}

const aucuneEcriture = (j) => {
  assert.deepStrictEqual(j.firestore.ecritures, [], "écriture Firestore");
  assert.deepStrictEqual(j.airtable.ecritures, [], "écriture Airtable");
};

const results = [];
async function test(name, f) {
  try { await f(); results.push(`✅ ${name}`); } catch (e) { results.push(`❌ ${name}\n     ${e.message}`); }
}

(async () => {
  // ── Un test par refus (avec --apply : rien n'est écrit pour autant) ──
  const refus = async (code, prepa, opts = {}) => {
    const j = jeu(prepa);
    const b = await j.lancer({ apply: true, ...opts });
    assert.strictEqual(b.statut, "REFUS");
    assert.strictEqual(b.refus, code);
    aucuneEcriture(j);
    assert.ok(j.lignes.some((l) => l.includes(code) && l.includes("Rien n'a été écrit")));
  };

  await test("refus : arguments invalides (uid, club, prénom vide)", async () => {
    await refus("ARGUMENTS_INVALIDES", {}, { uid: 'abc"def' });
    await refus("ARGUMENTS_INVALIDES", {}, { clubId: "Club de Wass" });
    await refus("ARGUMENTS_INVALIDES", {}, { prenom: "   " });
    await refus("ARGUMENTS_INVALIDES", {}, { nom: "x".repeat(101) });
  });
  await test("refus : aucun compte Firebase Auth", async () => {
    await refus("COMPTE_AUTH_ABSENT", { comptes: {} });
  });
  await test("refus : coaches/{uid} absent", async () => {
    await refus("DOCUMENT_COACH_ABSENT", { docs: { [`coaches/${UID}`]: undefined } });
  });
  await test("refus : aucune fiche Coach pour l'uid (contrôle exact derrière la formule)", async () => {
    await refus("FICHE_COACH_ABSENTE", { fiches: [{ id: AUTRE_FICHE, fields: { "Firebase UID": AUTRE_UID, Club: [WASS] } }] });
  });
  await test("refus : plusieurs fiches Coach pour l'uid", async () => {
    await refus("FICHES_COACH_MULTIPLES", { fiches: [
      { id: FICHE, fields: { "Firebase UID": UID, Club: [WASS] } },
      { id: AUTRE_FICHE, fields: { "Firebase UID": UID, Club: [] } },
    ] });
  });
  await test("refus : club introuvable dans Airtable", async () => {
    await refus("CLUB_INTROUVABLE", {}, { clubId: rec(99) });
  });
  await test("refus : nouveau club verrouillé par un autre uid (clubClaims)", async () => {
    await refus("CLUB_RESERVE_VERROU", { docs: { [`clubClaims/${WASS}`]: { uid: AUTRE_UID } } });
  });
  await test("refus : nouveau club dans un autre document coaches", async () => {
    await refus("CLUB_RESERVE_FIRESTORE", { docs: { [`coaches/${AUTRE_UID}`]: { clubId: WASS, clubName: "Club de Wass" } } });
  });
  await test("refus : nouveau club lié à une autre fiche Coach dans Airtable", async () => {
    await refus("CLUB_RESERVE_AIRTABLE", { clubs: { [WASS]: { "Nom du club": "Club de Wass", Coach: [AUTRE_FICHE] } } });
  });
  await test("refus : verrou posé par un autre uid entre la lecture et la transaction", async () => {
    const j = jeu({ avantTransaction: (docs) => { docs[`clubClaims/${WASS}`] = { uid: AUTRE_UID }; } });
    const b = await j.lancer({ apply: true });
    assert.strictEqual(b.refus, "CLUB_RESERVE_VERROU");
    aucuneEcriture(j);
  });

  // ── Essai à blanc ──
  await test("essai à blanc : annonce les écritures, n'écrit rien", async () => {
    const j = jeu();
    const b = await j.lancer({ prenom: "Wass" });
    assert.strictEqual(b.statut, "A_FAIRE");
    aucuneEcriture(j);
    const sortie = j.lignes.join("\n");
    assert.ok(j.lignes[0].includes("ESSAI À BLANC"));
    assert.ok(sortie.includes("clubId : à changer"));
    assert.ok(sortie.includes("firstName : à remplacer"));
    assert.ok(sortie.includes(`Verrou clubClaims/${WASS} : à créer`));
    assert.ok(sortie.includes(`Anciens verrous de cet uid à supprimer : ${BOXE}`));
    assert.ok(sortie.includes("déjà à jour")); // fiche Airtable déjà sur Club de Wass
    assert.ok(sortie.includes("--apply"));
  });

  // ── Exécution ──
  await test("--apply : Firestore, verrous, version ; fiche Airtable déjà à jour non réécrite ; coaches jamais supprimé", async () => {
    const j = jeu();
    const b = await j.lancer({ apply: true, prenom: "Wass", nom: "SCOTT" });
    assert.strictEqual(b.statut, "FAIT");
    const d = j.firestore.docs;
    assert.strictEqual(d[`coaches/${UID}`].clubId, WASS);
    assert.strictEqual(d[`coaches/${UID}`].clubName, "Club de Wass");
    assert.strictEqual(d[`coaches/${UID}`].firstName, "Wass");
    assert.strictEqual(d[`coaches/${UID}`].lastName, "SCOTT");
    assert.strictEqual(d[`coaches/${UID}`].email, EMAIL); // le reste du document est conservé
    assert.strictEqual(d[`clubClaims/${WASS}`].uid, UID);
    assert.strictEqual(d[`clubClaims/${BOXE}`], undefined); // BOXE 85 libéré
    assert.ok(d[`versionsFicheCoach/${UID}`].version);
    assert.deepStrictEqual(j.airtable.ecritures, []);
    const update = j.firestore.ecritures.find(([op, p]) => op === "update" && p === `coaches/${UID}`);
    assert.ok(!("lastName" in update[2]), "lastName déjà à jour : non réécrit");
    assert.ok(!j.firestore.ecritures.some(([op, p]) => op === "delete" && p.startsWith("coaches/")));
  });
  await test("--apply : fiche Airtable remplacée quand elle porte un autre club", async () => {
    const j = jeu({ fiches: [{ id: FICHE, fields: { "Firebase UID": UID, Club: [BOXE] } }], clubs: { [WASS]: { "Nom du club": "Club de Wass", Coach: [] } } });
    const b = await j.lancer({ apply: true });
    assert.strictEqual(b.statut, "FAIT");
    assert.deepStrictEqual(j.airtable.ecritures, [["Coach", FICHE, { Club: [WASS] }]]);
  });
  await test("--apply : un ancien verrou porté par un autre uid est laissé en place", async () => {
    const j = jeu({ docs: { [`clubClaims/${BOXE}`]: { uid: AUTRE_UID } } });
    await j.lancer({ apply: true });
    assert.strictEqual(j.firestore.docs[`clubClaims/${BOXE}`].uid, AUTRE_UID);
  });

  // ── Relances ──
  await test("relance après --apply : rien à faire, aucune écriture", async () => {
    const j = jeu();
    await j.lancer({ apply: true, prenom: "Wass" });
    const avantF = j.firestore.ecritures.length;
    const avantA = j.airtable.ecritures.length;
    const b = await j.lancer({ apply: true, prenom: "Wass" });
    assert.strictEqual(b.statut, "DEJA_A_JOUR");
    assert.strictEqual(j.firestore.ecritures.length, avantF);
    assert.strictEqual(j.airtable.ecritures.length, avantA);
  });
  await test("relance après un échec Airtable : seule la fiche Airtable est réécrite", async () => {
    const fiches = [{ id: FICHE, fields: { "Firebase UID": UID, Club: [BOXE] } }];
    const clubs = { [WASS]: { "Nom du club": "Club de Wass", Coach: [] } };
    const j = jeu({ fiches, clubs, echecUpdate: true });
    const b1 = await j.lancer({ apply: true });
    assert.strictEqual(b1.statut, "INCOMPLET");
    assert.strictEqual(j.firestore.docs[`coaches/${UID}`].clubId, WASS);
    // Même Firestore, Airtable rétabli
    const airtable = fauxAirtable({ fiches, clubs: { [WASS]: clubs[WASS], [BOXE]: { "Nom du club": "BOXE 85", Coach: [FICHE] } } });
    const avantF = j.firestore.ecritures.length;
    const b2 = await traiter({ firestore: j.firestore, auth: { getUser: async () => ({}) }, base: airtable.base, uid: UID, clubId: WASS, apply: true, log: () => {} });
    assert.strictEqual(b2.statut, "FAIT");
    assert.deepStrictEqual(airtable.ecritures, [["Coach", FICHE, { Club: [WASS] }]]);
    const nouvelles = j.firestore.ecritures.slice(avantF);
    assert.deepStrictEqual(nouvelles.map(([op, p]) => `${op} ${p}`), [`set versionsFicheCoach/${UID}`]);
  });

  // ── Sorties ──
  await test("aucun e-mail, téléphone, prénom, nom ni uid complet dans la sortie", async () => {
    const j = jeu();
    await j.lancer({ prenom: "Wass", nom: "SCOTT" });
    await j.lancer({ apply: true, prenom: "Wass", nom: "SCOTT" });
    const sortie = j.lignes.join("\n");
    for (const interdit of [EMAIL, TEL, UID, "Wassila", "SCOTT"]) assert.ok(!sortie.includes(interdit), interdit);
    assert.ok(sortie.includes(UID.slice(0, 6)));
  });
  await test("lecture des arguments : --uid X et --uid=X", async () => {
    assert.strictEqual(lireArgument(["--uid", "abc", "--apply"], "uid"), "abc");
    assert.strictEqual(lireArgument(["--club=recX"], "club"), "recX");
    assert.strictEqual(lireArgument(["--apply"], "prenom"), undefined);
  });

  console.log(results.join("\n"));
  const echecs = results.filter((r) => r.startsWith("❌")).length;
  console.log(`\n${results.length - echecs}/${results.length} tests réussis (script changerClubCoach)`);
  process.exit(echecs ? 1 : 0);
})();
