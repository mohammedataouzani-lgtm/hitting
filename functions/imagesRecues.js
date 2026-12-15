// Contrôle des images reçues en base64 (A8, n° 16 ; aussi les photos d'A3).
//
// Le format est reconnu aux premiers octets du fichier, jamais d'après ce que
// déclare le client. Formats acceptés : ceux que peut produire le sélecteur
// d'images de l'app avec ses réglages (qualité < 1, et recadrage ou mode
// « Compatible » sur iPhone) — JPEG le plus souvent, PNG, et GIF / WebP dans
// de rares cas — tous affichables par Airtable et les navigateurs. HEIC est
// refusé : seul Safari l'affiche.
//
// Taille maximale : 8 Mo une fois décodée. Une requête plus lourde que la
// limite de Cloud Functions (environ 10 Mo) n'arrive de toute façon pas
// jusqu'ici : cette limite ne refuse donc aucune photo acceptée jusqu'à présent.

const TAILLE_MAX_IMAGE = 8 * 1024 * 1024;

const FORMATS = [
  { type: "image/jpeg", ext: "jpg", reconnaitre: (b) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { type: "image/png", ext: "png", reconnaitre: (b) => b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { type: "image/gif", ext: "gif", reconnaitre: (b) => b.length >= 6 && ["GIF87a", "GIF89a"].includes(b.subarray(0, 6).toString("latin1")) },
  { type: "image/webp", ext: "webp", reconnaitre: (b) => b.length >= 12 && b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP" },
];

const MESSAGES = {
  IMAGE_TROP_LOURDE: "Cette image est trop lourde (8 Mo au maximum). Choisissez une autre image.",
  IMAGE_FORMAT: "Ce format d'image n'est pas accepté. Choisissez une photo au format JPEG ou PNG.",
};

const refus = (code) => ({ ok: false, code, message: MESSAGES[code] });

// base64 : chaîne reçue du client (un éventuel préfixe « data:…;base64, » est
// toléré). Retourne { ok: true, image: { buffer, type, ext } } ou
// { ok: false, code, message }.
function lireImageBase64(base64) {
  if (typeof base64 !== "string") return refus("IMAGE_FORMAT");
  const brut = base64.replace(/^data:[^,]*;base64,/, "").replace(/\s+/g, "");
  if (!brut || !/^[A-Za-z0-9+/]+={0,2}$/.test(brut)) return refus("IMAGE_FORMAT");
  // Taille vérifiée avant de décoder (3 octets pour 4 caractères)
  const taille = Math.floor((brut.length * 3) / 4) - (brut.endsWith("==") ? 2 : brut.endsWith("=") ? 1 : 0);
  if (taille > TAILLE_MAX_IMAGE) return refus("IMAGE_TROP_LOURDE");
  const buffer = Buffer.from(brut, "base64");
  const format = FORMATS.find((f) => f.reconnaitre(buffer));
  if (!format) return refus("IMAGE_FORMAT");
  return { ok: true, image: { buffer, type: format.type, ext: format.ext } };
}

// Lit plusieurs images d'une requête : { nomDuChamp: base64 | vide }.
// Les champs vides sont ignorés. Retourne { ok: true, images: { nom: image } }
// ou { ok: false, champ, code, message } pour la première image refusée.
function lireImages(champs) {
  const images = {};
  for (const [champ, valeur] of Object.entries(champs)) {
    if (!valeur) continue;
    const r = lireImageBase64(valeur);
    if (!r.ok) return { ...r, champ };
    images[champ] = r.image;
  }
  return { ok: true, images };
}

// Réponse 400 commune aux fonctions qui reçoivent des images
const refuserImage = (res, r) => res.status(400).json({ success: false, code: r.code, champ: r.champ, error: r.message });

module.exports = { TAILLE_MAX_IMAGE, lireImageBase64, lireImages, refuserImage };
