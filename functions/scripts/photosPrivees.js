/*
 * Repasse en privé les photos de licence et de boxeurs déjà publiques dans
 * Storage (n° 4 de AUDIT.md). Ne supprime rien.
 *
 * L'app n'est pas touchée : elle affiche la copie que fait Airtable de chaque
 * pièce jointe, jamais le fichier Storage.
 *
 * PAR DÉFAUT : ESSAI À BLANC. Le script lit tout et affiche ce qu'il ferait,
 * sans rien modifier. Ajouter --apply pour exécuter réellement.
 * Il n'affiche aucun nom de fichier (ils contiennent l'uid du coach) : seulement
 * des nombres et des dates.
 *
 * À lancer depuis Cloud Shell (console Google Cloud), avec votre propre accès :
 *   git clone <dépôt> hitting && cd hitting/functions && npm ci
 *   node scripts/photosPrivees.js --bucket=<nom du bucket, sans gs://>            # essai à blanc
 *   node scripts/photosPrivees.js --bucket=<nom du bucket, sans gs://> --apply    # exécution réelle
 * Le nom du bucket est affiché dans la console Firebase › Storage (gs://…).
 */

const DOSSIERS = ["licences/", "boxeurs/"];
const PAR_LOT = 10; // fichiers traités en parallèle

// Fichier lisible par tout le monde via son ACL (entité allUsers) ?
async function estPublic(file) {
  try {
    const [acl] = await file.acl.get({ entity: "allUsers" });
    return !!acl;
  } catch (err) {
    if (err.code === 404) return false;
    throw err;
  }
}

// Accès public accordé au bucket entier (IAM), qu'aucune ACL ne peut annuler.
async function membresPublicsDuBucket(bucket) {
  const [policy] = await bucket.iam.getPolicy({ requestedPolicyVersion: 3 });
  const publics = [];
  for (const binding of policy.bindings || []) {
    for (const membre of binding.members || []) {
      if (membre === "allUsers" || membre === "allAuthenticatedUsers") publics.push(`${binding.role} → ${membre}`);
    }
  }
  return publics;
}

async function traiter(bucket, { apply = false, log = console.log } = {}) {
  const bilan = { apply, dossiers: {}, erreurs: 0, publicsBucket: [] };

  const [metadata] = await bucket.getMetadata();
  const uniforme = !!(metadata.iamConfiguration
    && metadata.iamConfiguration.uniformBucketLevelAccess
    && metadata.iamConfiguration.uniformBucketLevelAccess.enabled);
  bilan.publicsBucket = await membresPublicsDuBucket(bucket);

  log(apply ? "=== EXÉCUTION RÉELLE (--apply) ===" : "=== ESSAI À BLANC (rien n'est modifié) ===");
  if (bilan.publicsBucket.length > 0) {
    log(`⚠️  Le bucket entier est public par l'IAM (${bilan.publicsBucket.join(", ")}).`);
    log("    Repasser les fichiers en privé ne suffit pas : retirez d'abord cet accès dans la console Google Cloud.");
  }
  if (uniforme) {
    log("ℹ️  Accès uniforme au niveau du bucket activé : les ACL de fichier ne s'appliquent pas, rien à faire fichier par fichier.");
    return bilan;
  }

  for (const prefixe of DOSSIERS) {
    const [files] = await bucket.getFiles({ prefix: prefixe });
    const d = { total: files.length, publics: 0, rendusPrives: 0, erreurs: 0, plusAncien: null, plusRecent: null };
    for (let i = 0; i < files.length; i += PAR_LOT) {
      await Promise.all(files.slice(i, i + PAR_LOT).map(async (file) => {
        try {
          if (!(await estPublic(file))) return;
          d.publics++;
          const cree = file.metadata && file.metadata.timeCreated ? String(file.metadata.timeCreated).slice(0, 10) : null;
          if (cree && (!d.plusAncien || cree < d.plusAncien)) d.plusAncien = cree;
          if (cree && (!d.plusRecent || cree > d.plusRecent)) d.plusRecent = cree;
          if (apply) {
            await file.makePrivate();
            d.rendusPrives++;
          }
        } catch (err) {
          d.erreurs++;
          log(`❌ ${prefixe} : un fichier n'a pas pu être traité (${err.code || err.message})`);
        }
      }));
    }
    bilan.dossiers[prefixe] = d;
    bilan.erreurs += d.erreurs;
    const periode = d.publics ? ` (créés du ${d.plusAncien || "?"} au ${d.plusRecent || "?"})` : "";
    log(`${prefixe} : ${d.total} fichier(s), dont ${d.publics} public(s)${periode}` +
      (apply ? ` → ${d.rendusPrives} repassé(s) en privé` : " → seraient repassés en privé avec --apply") +
      (d.erreurs ? `, ${d.erreurs} erreur(s)` : ""));
  }
  return bilan;
}

module.exports = { traiter, estPublic, DOSSIERS };

if (require.main === module) {
  const apply = process.argv.includes("--apply");
  const argBucket = process.argv.find((a) => a.startsWith("--bucket="));
  const nomBucket = argBucket ? argBucket.slice("--bucket=".length).replace(/^gs:\/\//, "").replace(/\/$/, "") : "";
  if (!nomBucket) {
    console.error("Indiquez le bucket : --bucket=<nom affiché dans la console Firebase › Storage, sans gs://>");
    process.exit(2);
  }
  const admin = require("firebase-admin");
  admin.initializeApp({ projectId: "hitting-23de9", storageBucket: nomBucket });
  traiter(admin.storage().bucket(), { apply })
    .then((bilan) => process.exit(bilan.erreurs ? 1 : 0))
    .catch((err) => { console.error("❌ Arrêt :", err.message); process.exit(1); });
}
