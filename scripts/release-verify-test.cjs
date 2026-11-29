// Checks electron/release-verify.cjs, the signed-manifest check the updater runs before installing.
//
//   node scripts/release-verify-test.cjs                      throwaway key: accept and reject cases
//   node scripts/release-verify-test.cjs release/manifest-v0.1.49 [release]
//       also: that manifest (from sign-release.mjs --dry-run) verifies with the key the app pins, and
//       the local builds named in it hash to the signed values; tampered copies of it are rejected.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const rv = require("../electron/release-verify.cjs");

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`ok    ${name}`);
  } catch (e) {
    console.log(`FAIL  ${name}\n      ${e.stack || e}`);
    process.exitCode = 1;
  }
}
const rejects = async (fn, re) => assert.rejects(async () => fn(), re);

const rawPublic = (key) => {
  const der = crypto.createPublicKey(key).export({ type: "spki", format: "der" });
  return der.subarray(der.length - 32).toString("base64");
};

(async () => {
  const { privateKey } = crypto.generateKeyPairSync("ed25519");
  const pub = rawPublic(privateKey);
  const other = rawPublic(crypto.generateKeyPairSync("ed25519").privateKey);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ou-release-verify-"));
  const zipFile = path.join(tmp, "OpenUncensored-9.9.9-mac-arm64.zip");
  fs.writeFileSync(zipFile, crypto.randomBytes(4096));
  const zipHash = crypto.createHash("sha256").update(fs.readFileSync(zipFile)).digest("hex");
  const exeHash = "a".repeat(64);
  const body = (over = {}) =>
    Buffer.from(
      JSON.stringify(
        {
          version: "9.9.9",
          tag: "v9.9.9",
          assets: { "OpenUncensored-9.9.9-mac-arm64.zip": zipHash, "OpenUncensored-Setup-9.9.9-win-x64.exe": exeHash },
          created: "2026-11-28T00:00:00.000Z",
          ...over,
        },
        null,
        2,
      ) + "\n",
    );
  const sign = (buf, key = privateKey) => crypto.sign(null, buf, key).toString("base64");
  const manifest = body();
  const sig = sign(manifest);
  const ok = { manifest, signature: sig, version: "9.9.9", tag: "v9.9.9", publicKey: pub };

  await test("accepts a correctly signed manifest", () => {
    const m = rv.verifyManifest(ok);
    assert.equal(rv.signedHash(m, "OpenUncensored-9.9.9-mac-arm64.zip"), zipHash);
  });
  await test("accepts the signature with a trailing newline (as the .sig file has)", () => rv.verifyManifest({ ...ok, signature: Buffer.from(sig + "\n") }));
  await test("rejects a tampered manifest (one byte changed)", () => {
    const bad = Buffer.from(manifest);
    bad[bad.indexOf(zipHash) + 3] ^= 1;
    assert.throws(() => rv.verifyManifest({ ...ok, manifest: bad }), /signature is not valid/);
  });
  await test("rejects a manifest with a swapped asset hash, re-signed by another key", () => {
    const bad = body({ assets: { "OpenUncensored-9.9.9-mac-arm64.zip": "b".repeat(64) } });
    assert.throws(() => rv.verifyManifest({ ...ok, manifest: bad, signature: sign(bad, crypto.generateKeyPairSync("ed25519").privateKey) }), /signature is not valid/);
  });
  await test("rejects whitespace added to the signed bytes", () => assert.throws(() => rv.verifyManifest({ ...ok, manifest: Buffer.concat([manifest, Buffer.from(" ")]) }), /not valid/));
  await test("rejects a missing signature", () => assert.throws(() => rv.verifyManifest({ ...ok, signature: undefined }), /signature is missing/));
  await test("rejects an empty signature", () => assert.throws(() => rv.verifyManifest({ ...ok, signature: "" }), /malformed/));
  await test("rejects a missing manifest", () => assert.throws(() => rv.verifyManifest({ ...ok, manifest: undefined }), /manifest is missing/));
  await test("rejects a signature by a different key", () => assert.throws(() => rv.verifyManifest({ ...ok, publicKey: other }), /not valid/));
  await test("rejects a signed manifest for another version", () => assert.throws(() => rv.verifyManifest({ ...ok, version: "9.9.10", tag: "v9.9.10" }), /not v9\.9\.10/));
  await test("rejects a signed manifest whose tag differs", () => {
    const m = body({ tag: "v9.9.8" });
    assert.throws(() => rv.verifyManifest({ ...ok, manifest: m, signature: sign(m) }), /is for v9\.9\.8/);
  });
  await test("rejects an asset the manifest does not list", () => assert.throws(() => rv.signedHash(rv.verifyManifest(ok), "evil-mac-arm64.zip"), /no checksum/));
  await test("checkFile accepts the signed file", () => rv.checkFile(zipFile, zipHash));
  await test("checkFile rejects a file that differs from the signed hash (tampered asset)", async () => {
    const evil = path.join(tmp, "evil.zip");
    fs.writeFileSync(evil, Buffer.concat([fs.readFileSync(zipFile), Buffer.from("x")]));
    await rejects(() => rv.checkFile(evil, zipHash), /does not match the signed release manifest/);
  });
  await test("the pinned key parses as an Ed25519 public key", () => assert.equal(rv.publicKeyFromBase64(rv.RELEASE_PUBLIC_KEY).asymmetricKeyType, "ed25519"));

  // signedAssetFor: what the updater calls on a GitHub release before downloading anything big.
  const files = { "https://x/m": manifest, "https://x/s": Buffer.from(sig + "\n") };
  const fetchBytes = async (url, max) => {
    if (!(url in files)) throw new Error(`HTTP 404 ${url}`);
    assert.ok(files[url].length <= max);
    return files[url];
  };
  const release = (assets) => ({ tag_name: "v9.9.9", assets });
  const zipAsset = { name: "OpenUncensored-9.9.9-mac-arm64.zip", size: 4096, browser_download_url: "https://x/zip" };
  const exeAsset = { name: "OpenUncensored-Setup-9.9.9-win-x64.exe", size: 10, browser_download_url: "https://x/exe" };
  const mAsset = { name: rv.MANIFEST, size: manifest.length, browser_download_url: "https://x/m" };
  const sAsset = { name: rv.SIGNATURE, size: 89, browser_download_url: "https://x/s" };
  await test("release: picks the signed Mac zip and its signed hash", async () => {
    const r = await rv.signedAssetFor(release([zipAsset, exeAsset, mAsset, sAsset]), "-mac-arm64.zip", { fetchBytes, publicKey: pub });
    assert.equal(r.asset, zipAsset);
    assert.equal(r.sha256, zipHash);
  });
  await test("release: picks the signed Windows installer", async () => {
    const r = await rv.signedAssetFor(release([zipAsset, exeAsset, mAsset, sAsset]), "-win-x64.exe", { fetchBytes, publicKey: pub });
    assert.equal(r.asset, exeAsset);
  });
  await test("release: a decoy file listed first is ignored (only the signed name counts)", async () => {
    const decoy = { name: "AAA-mac-arm64.zip", size: 1, browser_download_url: "https://x/decoy" };
    const r = await rv.signedAssetFor(release([decoy, zipAsset, mAsset, sAsset]), "-mac-arm64.zip", { fetchBytes, publicKey: pub });
    assert.equal(r.asset, zipAsset);
  });
  await test("release: no manifest, no update", () => rejects(() => rv.signedAssetFor(release([zipAsset, sAsset]), "-mac-arm64.zip", { fetchBytes, publicKey: pub }), /has no release-manifest\.json$/));
  await test("release: no signature file, no update", () => rejects(() => rv.signedAssetFor(release([zipAsset, mAsset]), "-mac-arm64.zip", { fetchBytes, publicKey: pub }), /has no release-manifest\.json\.sig/));
  await test("release: signed file missing from the release", () => rejects(() => rv.signedAssetFor(release([mAsset, sAsset]), "-mac-arm64.zip", { fetchBytes, publicKey: pub }), /is missing/));
  await test("release: the manifest of another release (replayed under a new tag)", () =>
    rejects(() => rv.signedAssetFor({ tag_name: "v9.9.10", assets: [zipAsset, mAsset, sAsset] }, "-mac-arm64.zip", { fetchBytes, publicKey: pub }), /not v9\.9\.10/));
  await test("release: signed with the pinned key by default, so a throwaway key's signature fails", () =>
    rejects(() => rv.signedAssetFor(release([zipAsset, mAsset, sAsset]), "-mac-arm64.zip", { fetchBytes }), /not valid/));

  // The real dry-run manifest, against the key this app pins.
  const [dir, localDir] = process.argv.slice(2);
  if (dir) {
    const m = fs.readFileSync(path.join(dir, rv.MANIFEST));
    const s = fs.readFileSync(path.join(dir, rv.SIGNATURE));
    const parsed = JSON.parse(m.toString("utf8"));
    const real = { manifest: m, signature: s, version: parsed.version, tag: parsed.tag };
    await test(`${parsed.tag}: verifies with the pinned key ${rv.RELEASE_PUBLIC_KEY}`, () => rv.verifyManifest(real));
    await test(`${parsed.tag}: a one-byte change to the manifest is rejected`, () => {
      const bad = Buffer.from(m);
      bad[bad.length - 5] ^= 1;
      assert.throws(() => rv.verifyManifest({ ...real, manifest: bad }), /not valid/);
    });
    await test(`${parsed.tag}: an edited asset hash in the manifest is rejected`, () => {
      const name = Object.keys(parsed.assets)[0];
      const bad = Buffer.from(m.toString("utf8").replace(parsed.assets[name], "0".repeat(64)));
      assert.throws(() => rv.verifyManifest({ ...real, manifest: bad }), /not valid/);
    });
    await test(`${parsed.tag}: a missing signature is rejected`, () => assert.throws(() => rv.verifyManifest({ ...real, signature: undefined }), /missing/));
    await test(`${parsed.tag}: is not accepted as another version`, () => assert.throws(() => rv.verifyManifest({ ...real, version: "0.1.99", tag: "v0.1.99" }), /not v0\.1\.99/));
    if (localDir) {
      for (const name of Object.keys(parsed.assets)) {
        const file = path.join(localDir, name);
        if (!fs.existsSync(file)) continue;
        await test(`${parsed.tag}: local ${name} hashes to the signed value`, () => rv.checkFile(file, rv.signedHash(parsed, name)));
      }
    }
  }

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\n${passed} passed${process.exitCode ? ", some FAILED" : ""}`);
})();
