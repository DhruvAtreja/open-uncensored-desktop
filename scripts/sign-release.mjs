// Signs a GitHub release: writes release-manifest.json (version, tag and the SHA-256 of every file in the
// release) and release-manifest.json.sig (base64 Ed25519 signature over the manifest's exact bytes, made
// with the key from scripts/gen-release-key.mjs), then uploads both to the release. Installed apps install
// an update only when this signature checks out against the key they pin (electron/release-verify.cjs).
//
// Run it last, once every file is on the release (the Mac zip and the Windows installer from CI): a file
// added afterwards is not in the manifest, and the apps that need it will not update until it is signed.
//
//   node scripts/sign-release.mjs <tag> [--dry-run] [--dir <folder of local builds>] [--out <folder>]
//
// Checksums: a file that is also in --dir (default release/, where npm run dist puts the Mac zip) is hashed
// locally and must match what GitHub reports for the uploaded copy; any other file (the installer CI built)
// takes the SHA-256 GitHub computed on upload ("digest"), or is downloaded and hashed when there is none.
// --dry-run writes the two files to --out (default release/manifest-<tag>/) and uploads nothing.
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { KEY_FILE, publicKeyBase64 } from "./gen-release-key.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO = "DhruvAtreja/open-uncensored-desktop";
const require = createRequire(import.meta.url);
const { RELEASE_PUBLIC_KEY, MANIFEST, SIGNATURE, verifyManifest } = require("../electron/release-verify.cjs");

function args() {
  const argv = process.argv.slice(2);
  const opt = { tag: null, dryRun: false, dir: path.join(ROOT, "release"), out: null, key: KEY_FILE };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") opt.dryRun = true;
    else if (a === "--dir") opt.dir = path.resolve(argv[++i]);
    else if (a === "--out") opt.out = path.resolve(argv[++i]);
    else if (a === "--key") opt.key = path.resolve(argv[++i]);
    else if (!a.startsWith("--") && !opt.tag) opt.tag = a;
    else throw new Error(`unknown argument ${a}`);
  }
  if (!opt.tag || !/^v\d+\.\d+\.\d+$/.test(opt.tag)) {
    throw new Error("usage: node scripts/sign-release.mjs <tag like v0.1.50> [--dry-run] [--dir <folder>] [--out <folder>]");
  }
  opt.out ??= path.join(ROOT, "release", `manifest-${opt.tag}`);
  return opt;
}

const gh = (...a) => execFileSync("gh", a, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });

async function sha256File(file) {
  const hash = crypto.createHash("sha256");
  await pipeline(fs.createReadStream(file), hash);
  return hash.digest("hex");
}

async function sha256Url(url) {
  const res = await fetch(url, { headers: { "User-Agent": "open-uncensored-sign-release" } });
  if (!res.ok || !res.body) throw new Error(`download ${url}: HTTP ${res.status}`);
  const hash = crypto.createHash("sha256");
  await pipeline(Readable.fromWeb(res.body), hash);
  return hash.digest("hex");
}

async function main() {
  const opt = args();
  const version = opt.tag.slice(1);

  // The key: present, private to this user, and the one the app pins (else no installed app could update).
  const mode = fs.statSync(opt.key).mode & 0o777;
  if (mode & 0o077) throw new Error(`${opt.key} is readable by other users (mode ${mode.toString(8)}); chmod 600 it first`);
  const privateKey = crypto.createPrivateKey(fs.readFileSync(opt.key));
  if (privateKey.asymmetricKeyType !== "ed25519") throw new Error(`${opt.key} is not an Ed25519 key`);
  const pub = publicKeyBase64(privateKey);
  if (pub !== RELEASE_PUBLIC_KEY) {
    throw new Error(`this key's public half (${pub}) is not the one pinned in electron/release-verify.cjs (${RELEASE_PUBLIC_KEY})`);
  }

  const release = JSON.parse(gh("release", "view", opt.tag, "--repo", REPO, "--json", "tagName,assets,isDraft"));
  if (release.tagName !== opt.tag) throw new Error(`gh returned release ${release.tagName}, not ${opt.tag}`);
  const files = release.assets.filter((a) => a.name !== MANIFEST && a.name !== SIGNATURE);
  if (!files.length) throw new Error(`release ${opt.tag} has no files to sign`);

  const assets = {};
  for (const a of files.sort((x, y) => x.name.localeCompare(y.name))) {
    if (a.state && a.state !== "uploaded") throw new Error(`${a.name} is not fully uploaded (state ${a.state})`);
    const published = typeof a.digest === "string" && a.digest.startsWith("sha256:") ? a.digest.slice(7).toLowerCase() : null;
    const local = path.join(opt.dir, a.name);
    let hash;
    let from;
    if (fs.existsSync(local)) {
      if (fs.statSync(local).size !== a.size) throw new Error(`${a.name}: the local build (${local}) and the uploaded file differ in size`);
      hash = await sha256File(local);
      if (published && published !== hash) throw new Error(`${a.name}: the local build and the uploaded file differ (${hash} vs ${published})`);
      from = published ? "local build, same as GitHub's digest" : "local build";
    } else if (published) {
      hash = published;
      from = "GitHub digest (no local copy)";
    } else {
      hash = await sha256Url(a.url);
      from = "downloaded and hashed";
    }
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error(`${a.name}: bad checksum ${hash}`);
    assets[a.name] = hash;
    console.log(`  ${a.name}  ${hash}  (${from})`);
  }

  const manifest = Buffer.from(JSON.stringify({ version, tag: opt.tag, assets, created: new Date().toISOString() }, null, 2) + "\n");
  const signature = crypto.sign(null, manifest, privateKey).toString("base64");
  verifyManifest({ manifest, signature, version, tag: opt.tag }); // with the pinned key, as the app will

  fs.mkdirSync(opt.out, { recursive: true });
  const manifestFile = path.join(opt.out, MANIFEST);
  const sigFile = path.join(opt.out, SIGNATURE);
  fs.writeFileSync(manifestFile, manifest);
  fs.writeFileSync(sigFile, signature + "\n");
  console.log(`Wrote ${manifestFile}\n  and ${sigFile}`);

  if (opt.dryRun) {
    console.log("Dry run: nothing uploaded.");
    return;
  }
  gh("release", "upload", opt.tag, manifestFile, sigFile, "--clobber", "--repo", REPO);
  console.log(`Uploaded ${MANIFEST} and ${SIGNATURE} to ${opt.tag}.`);
}

main().catch((e) => {
  console.error(`sign-release: ${e.message || e}`);
  process.exit(1);
});
