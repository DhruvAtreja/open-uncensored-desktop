// Paths the model can type back. An attached file reaches the agent as a path in the message, and the
// model copies that path into its tool calls. Characters it cannot reproduce come back changed, chiefly
// the narrow no-break space (U+202F) macOS puts before AM/PM in every screenshot name since Ventura
// ("Screenshot 2026-12-03 at 5.58.12 PM.png"): the model writes a plain space and the image tool says
// "Reference image not found" for a file that is there (2026-12-03, a screenshot dragged from the macOS
// thumbnail; a screenshot dragged from Finder fails the same way).
// So the app attaches such files under a plain name (main.cjs file:save / file:plain), and the tools
// (image-tool.cjs, video-tool.cjs) look a missing path up loosely before giving up.
// Plain Node, no Electron: scripts/attach-test.cjs checks it directly. Unpacked with the tools (asarUnpack).
"use strict";

const fs = require("node:fs");
const path = require("node:path");

// Whitespace other than the plain space: no-break, narrow no-break, thin, ideographic, tabs, line breaks...
const ODD_SPACE = /[^\S ]/gu;
// Invisible format characters: zero-width space and joiners, direction marks, soft hyphen, BOM.
const INVISIBLE = /\p{Cf}/gu;

/** True when a path has characters a model is likely to type back differently. */
function hasOddChars(p) {
  const s = String(p);
  return /[^\S ]|\p{Cf}/u.test(s) || s !== s.normalize("NFC");
}

/** A file name made typeable: odd spaces become plain spaces, invisible characters go, NFC. */
function plainName(name) {
  return String(name).normalize("NFC").replace(ODD_SPACE, " ").replace(INVISIBLE, "");
}

/** The name a copied attachment is saved under in the temp folder: plain, no separators or reserved characters. */
function safeFileName(name) {
  const base = String(name || "file").split(/[\\/]/).pop();
  return plainName(base).replace(/[<>:"|?*\x00-\x1f]/g, "_").trim().slice(0, 120) || "file";
}

// How two names compare when a path is not found as written: all whitespace and invisible characters
// dropped, NFC. "5.58.12 PM", "5.58.12 PM" and "5.58.12PM" are the same name.
const looseKey = (name) => String(name).normalize("NFC").replace(/[\s\p{Cf}]/gu, "");

/**
 * The file a model meant: the path itself when it exists, otherwise the one file whose path differs from
 * it only in spaces and invisible characters, matched folder by folder. null when there is none, or when
 * more than one would match.
 */
function findFile(file) {
  const abs = path.resolve(String(file));
  if (fs.existsSync(abs)) return abs;
  const { root } = path.parse(abs);
  let cur = root;
  for (const part of abs.slice(root.length).split(path.sep).filter(Boolean)) {
    const exact = path.join(cur, part);
    if (fs.existsSync(exact)) {
      cur = exact;
      continue;
    }
    let names;
    try {
      names = fs.readdirSync(cur);
    } catch {
      return null;
    }
    const key = looseKey(part);
    const hits = names.filter((n) => looseKey(n) === key);
    if (hits.length !== 1) return null;
    cur = path.join(cur, hits[0]);
  }
  return fs.existsSync(cur) ? cur : null;
}

module.exports = { hasOddChars, plainName, safeFileName, findFile };
