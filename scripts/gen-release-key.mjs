// Creates the Ed25519 release signing key, once, and prints its PUBLIC half (raw 32 bytes, base64), the
// value pinned as RELEASE_PUBLIC_KEY in electron/release-verify.cjs. With --pem it also prints the public
// key as PEM. The private key goes to ~/.config/openuncensored/release-signing-key.pem (mode 600), outside
// the repo, and is never printed. Run again, it leaves an existing key alone and prints its public half.
//
//   node scripts/gen-release-key.mjs [--pem]
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const KEY_FILE = path.join(os.homedir(), ".config", "openuncensored", "release-signing-key.pem");

export function publicKeyBase64(key) {
  const der = crypto.createPublicKey(key).export({ type: "spki", format: "der" });
  return der.subarray(der.length - 32).toString("base64"); // the raw key is the last 32 bytes of the SPKI
}

function main() {
  const file = KEY_FILE;
  let privateKey;
  if (fs.existsSync(file)) {
    const mode = fs.statSync(file).mode & 0o777;
    if (mode !== 0o600) {
      fs.chmodSync(file, 0o600);
      console.error(`note: ${file} had mode ${mode.toString(8)}, now 600`);
    }
    privateKey = crypto.createPrivateKey(fs.readFileSync(file));
    if (privateKey.asymmetricKeyType !== "ed25519") throw new Error(`${file} is not an Ed25519 key`);
    console.error(`Using the existing key in ${file}`);
  } else {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const pair = crypto.generateKeyPairSync("ed25519");
    privateKey = pair.privateKey;
    // "wx": never overwrite a key that appeared in the meantime.
    fs.writeFileSync(file, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600, flag: "wx" });
    fs.chmodSync(file, 0o600);
    console.error(`Created a new release key in ${file} (mode 600). Back it up offline; it is never printed.`);
  }
  console.log(publicKeyBase64(privateKey));
  if (process.argv.includes("--pem")) console.log(crypto.createPublicKey(privateKey).export({ type: "spki", format: "pem" }).trim());
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main();
