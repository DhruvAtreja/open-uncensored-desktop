// Signed releases. A GitHub release is only trusted for an update when it carries release-manifest.json
// and release-manifest.json.sig, an Ed25519 signature over the manifest's exact bytes made with the
// release key (scripts/sign-release.mjs; the private key never leaves the release machine). The manifest
// names the version, the tag and the SHA-256 of every file in the release:
//   {"version":"x.y.z","tag":"vx.y.z","assets":{"<file name>":"<sha256 hex>"},"created":"<iso time>"}
// Up to 0.1.49 the only check was the SHA-256 GitHub reports for the file, from the same API response as
// the file itself, so anyone able to upload to the release (a leaked token, a CI job) could ship an update.
// Plain Node, no Electron import, so scripts/release-verify-test.cjs can check it directly.
const crypto = require("node:crypto");
const fs = require("node:fs");
const { pipeline } = require("node:stream/promises");

// The release key's public half (raw 32 bytes, base64), from scripts/gen-release-key.mjs.
const RELEASE_PUBLIC_KEY = "cmJQvxhCKFHTPE5aAbiOOps9bw/Gyn6n5W+Vz3Dipjk=";

const MANIFEST = "release-manifest.json";
const SIGNATURE = "release-manifest.json.sig";
const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_SIGNATURE_BYTES = 1024;
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex"); // DER header of an Ed25519 public key

/** A KeyObject from a raw 32-byte Ed25519 public key in base64. */
function publicKeyFromBase64(raw) {
  const bytes = Buffer.from(String(raw), "base64");
  if (bytes.length !== 32) throw new Error("the release public key is not 32 bytes");
  return crypto.createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, bytes]), format: "der", type: "spki" });
}

/**
 * Checks the signature over the manifest's exact bytes and that it is the manifest of this release.
 * Returns the parsed manifest; throws when anything is missing, malformed or does not match.
 */
function verifyManifest({ manifest, signature, version, tag, publicKey = RELEASE_PUBLIC_KEY }) {
  if (!Buffer.isBuffer(manifest) || manifest.length === 0) throw new Error("the release manifest is missing");
  if (signature === undefined || signature === null) throw new Error("the release manifest signature is missing");
  const sigText = Buffer.isBuffer(signature) ? signature.toString("utf8") : String(signature);
  const sig = Buffer.from(sigText.trim(), "base64");
  if (sig.length !== 64) throw new Error("the release manifest signature is malformed");
  const key = typeof publicKey === "string" ? publicKeyFromBase64(publicKey) : publicKey;
  if (!crypto.verify(null, manifest, key, sig)) throw new Error("the release manifest signature is not valid");
  let parsed;
  try {
    parsed = JSON.parse(manifest.toString("utf8"));
  } catch {
    throw new Error("the release manifest is not valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || !parsed.assets || typeof parsed.assets !== "object") {
    throw new Error("the release manifest lists no files");
  }
  if (parsed.version !== version || parsed.tag !== tag) {
    throw new Error(`the release manifest is for ${parsed.tag} (${parsed.version}), not ${tag} (${version})`);
  }
  return parsed;
}

/** The signed SHA-256 (lowercase hex) of one file of the release. */
function signedHash(manifest, name) {
  const want = manifest.assets[name];
  if (typeof want !== "string" || !/^[0-9a-f]{64}$/.test(want)) throw new Error(`the release manifest has no checksum for ${name}`);
  return want;
}

async function sha256File(file) {
  const hash = crypto.createHash("sha256");
  await pipeline(fs.createReadStream(file), hash);
  return hash.digest("hex");
}

/** Throws unless the downloaded file's SHA-256 is the one the manifest signed. */
async function checkFile(file, want) {
  const got = await sha256File(file);
  if (got !== want) throw new Error("the download does not match the signed release manifest");
  return got;
}

/**
 * Before anything big is downloaded: fetches and checks the release's signed manifest, then picks the
 * file to install by suffix ("-mac-arm64.zip", "-win-x64.exe") among the files the manifest signed.
 * fetchBytes(url, maxBytes) returns a Buffer. Returns { asset, sha256, manifest }; throws when the
 * release is unsigned, the signature or version is wrong, or the signed file is not in the release.
 */
async function signedAssetFor(release, suffix, { fetchBytes, publicKey = RELEASE_PUBLIC_KEY }) {
  const tag = String(release.tag_name || "");
  const version = tag.replace(/^v/, "");
  const assets = release.assets || [];
  const manifestAsset = assets.find((a) => a.name === MANIFEST);
  const sigAsset = assets.find((a) => a.name === SIGNATURE);
  if (!manifestAsset) throw new Error(`release ${tag} has no ${MANIFEST}`);
  if (!sigAsset) throw new Error(`release ${tag} has no ${SIGNATURE}`);
  if (manifestAsset.size > MAX_MANIFEST_BYTES || sigAsset.size > MAX_SIGNATURE_BYTES) throw new Error("the release manifest is too large");
  const manifestBytes = await fetchBytes(manifestAsset.browser_download_url, MAX_MANIFEST_BYTES);
  const sigBytes = await fetchBytes(sigAsset.browser_download_url, MAX_SIGNATURE_BYTES);
  const manifest = verifyManifest({ manifest: manifestBytes, signature: sigBytes, version, tag, publicKey });
  const names = Object.keys(manifest.assets).filter((n) => n.endsWith(suffix));
  if (names.length !== 1) throw new Error(`the release manifest has ${names.length} files ending in ${suffix}`);
  const asset = assets.find((a) => a.name === names[0]);
  if (!asset) throw new Error(`release ${tag} is missing ${names[0]}`);
  return { asset, sha256: signedHash(manifest, names[0]), manifest };
}

module.exports = {
  RELEASE_PUBLIC_KEY,
  MANIFEST,
  SIGNATURE,
  publicKeyFromBase64,
  verifyManifest,
  signedHash,
  sha256File,
  checkFile,
  signedAssetFor,
};
