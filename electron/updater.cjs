// Self-updates from the GitHub releases of this app, the way Claude's desktop app does: a new
// version downloads in the background and the sidebar offers "Relaunch to update".
//
// Electron's built-in updater (Squirrel.Mac) only accepts apps signed with an Apple Developer ID,
// and this app is ad-hoc signed, so the swap is done here instead:
//   1. at launch and every 30 minutes read the latest release; if its version is newer, check its signed
//      manifest (release-verify.cjs: an Ed25519 signature by the release key pinned in this app, for this
//      version and tag), download the "-mac-<arch>.zip" the manifest names, check the size, the SHA-256
//      the manifest signed and the one GitHub publishes, unpack it with ditto and check the new app's
//      code signature is intact. A release without a valid signed manifest is never installed;
//   2. on "Relaunch to update", a small detached shell script waits for this process to exit,
//      replaces the app bundle (keeping the old one until the new one is in place), clears the
//      quarantine flag and opens the new version.
// Development builds and copies running from a DMG or a translocated path never update themselves.
//
// Windows: the release's "-win-<arch>.exe" installer (per-user NSIS, no admin) is downloaded and
// checked the same way (signed manifest included), then run silently with --force-run, which replaces
// the app and reopens it.
// A download made by the app itself carries no "from the internet" mark, so SmartScreen does not
// stop it the way it stops a browser download of the same unsigned installer.
const { app } = require("electron");
const { execFile, spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { pipeline } = require("node:stream/promises");
const { Readable } = require("node:stream");
const { checkFile, signedAssetFor } = require("./release-verify.cjs");

const REPO = "DhruvAtreja/open-uncensored-desktop";
// OU_UPDATE_FEED and OU_UPDATE_IDLE_S are for development builds only: a packaged app ignores its launch
// environment here, so nobody who can set it (launchctl setenv, HKCU\Environment) can point it elsewhere.
const DEV = !app.isPackaged;
const FEED = (DEV && process.env.OU_UPDATE_FEED) || `https://api.github.com/repos/${REPO}/releases/latest`;
// A downloaded update also goes in without the click (2026-11-26). Many copies never relaunched, above all
// on Windows, where closing the window keeps the app in the tray, so they ran one or two versions behind:
//   * when the app quits, the update is installed and the app is not reopened;
//   * when nothing is running (no agent task, no chat reply) and the computer has had no keyboard or mouse
//     input for IDLE_INSTALL_S, the app relaunches into the new version.
// Not while the computer is shutting down or signing out, which could cut an install short.
//
// Every 30 minutes: with 4 hours, a copy left open did not offer a release made that morning until the
// evening. Two unauthenticated GitHub API calls an hour is far under its 60 an hour per address.
const CHECK_EVERY_MS = 30 * 60 * 1000;
const IDLE_INSTALL_S = (DEV && Number(process.env.OU_UPDATE_IDLE_S)) || 15 * 60;
const IDLE_POLL_MS = Math.min(60_000, IDLE_INSTALL_S * 1000);

let state = { status: "idle" }; // idle | checking | downloading | ready | installing | error
let endingSession = false; // the computer is shutting down or signing out
let listeners = [];
let checking = null;

const set = (next) => {
  state = next;
  for (const fn of listeners) fn(state);
};

const run = (cmd, args) =>
  new Promise((resolve, reject) =>
    execFile(cmd, args, { maxBuffer: 1 << 20 }, (err, stdout, stderr) => (err ? reject(new Error(stderr || err.message)) : resolve(stdout))),
  );

// Small files of a release (the manifest and its signature), with a size cap.
async function fetchBytes(url, maxBytes) {
  const res = await fetch(url, { headers: { "User-Agent": "open-uncensored-desktop" } });
  if (!res.ok) throw new Error(`release manifest download: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > maxBytes) throw new Error("release manifest download is too large");
  return buf;
}

function newer(a, b) {
  const pa = String(a).replace(/^v/, "").split(/[.-]/).map((n) => parseInt(n, 10) || 0);
  const pb = String(b).replace(/^v/, "").split(/[.-]/).map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) > (pb[i] ?? 0);
  }
  return false;
}

// /Applications/OpenUncensored.app, from .../OpenUncensored.app/Contents/MacOS/OpenUncensored
function currentBundle() {
  const exe = app.getPath("exe");
  const i = exe.indexOf(".app/Contents/MacOS/");
  return i < 0 ? null : exe.slice(0, i + 4);
}

const IS_WIN = process.platform === "win32";

function canSelfUpdate() {
  if (IS_WIN) {
    // Only the installed app (under %LOCALAPPDATA%\Programs), never a portable or unpacked copy.
    return app.isPackaged && !process.env.PORTABLE_EXECUTABLE_DIR && /\\Programs\\/i.test(app.getPath("exe"));
  }
  const bundle = currentBundle();
  if (!app.isPackaged || process.platform !== "darwin" || !bundle) return false;
  if (bundle.startsWith("/Volumes/") || bundle.includes("/AppTranslocation/")) return false;
  try {
    fs.accessSync(path.dirname(bundle), fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

async function check() {
  if (!canSelfUpdate() || state.status === "downloading" || state.status === "ready") return;
  set({ status: "checking" });
  const dir = path.join(app.getPath("userData"), "update");
  try {
    const res = await fetch(FEED, { headers: { Accept: "application/vnd.github+json", "User-Agent": "open-uncensored-desktop" } });
    if (!res.ok) throw new Error(`release feed: HTTP ${res.status}`);
    const release = await res.json();
    const version = String(release.tag_name || "").replace(/^v/, "");
    if (!version || !newer(version, app.getVersion())) return set({ status: "idle" });
    const arch = process.arch === "arm64" ? "arm64" : "x64";
    const suffix = IS_WIN ? `-win-${arch}.exe` : `-mac-${arch}.zip`;
    if (!(release.assets || []).some((a) => a.name.endsWith(suffix))) return set({ status: "idle" });
    // The signed manifest first, before the big download: an unsigned or wrongly signed release, or one
    // for another version, is skipped here (and tried again at the next check).
    const { asset, sha256: signed } = await signedAssetFor(release, suffix, { fetchBytes });

    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    const zip = path.join(dir, asset.name);
    set({ status: "downloading", version });
    const dl = await fetch(asset.browser_download_url, { headers: { "User-Agent": "open-uncensored-desktop" } });
    if (!dl.ok || !dl.body) throw new Error(`download: HTTP ${dl.status}`);
    await pipeline(Readable.fromWeb(dl.body), fs.createWriteStream(zip));

    if (asset.size && fs.statSync(zip).size !== asset.size) throw new Error("download is incomplete");
    const got = await checkFile(zip, signed); // the SHA-256 the release key signed
    const want = typeof asset.digest === "string" && asset.digest.startsWith("sha256:") ? asset.digest.slice(7) : null;
    if (want && got !== want) throw new Error("download does not match the published checksum");

    if (IS_WIN) return set({ status: "ready", version, app: zip }); // the installer itself

    const out = path.join(dir, "app");
    await run("/usr/bin/ditto", ["-x", "-k", zip, out]);
    const found = fs.readdirSync(out).find((n) => n.endsWith(".app"));
    if (!found) throw new Error("no app in the update");
    const next = path.join(out, found);
    await run("/usr/bin/codesign", ["--verify", "--deep", next]);
    fs.rmSync(zip, { force: true });
    set({ status: "ready", version, app: next });
  } catch (e) {
    console.error("update skipped, nothing installed:", e);
    fs.rmSync(dir, { recursive: true, force: true }); // a download that failed a check is not kept
    set({ status: "error", message: String(e.message || e) });
  }
}

function checkNow() {
  checking ??= check().finally(() => (checking = null));
  return checking;
}

// relaunch: reopen the new version (the button, idle) or not (the app is quitting anyway).
function install({ relaunch = true } = {}) {
  if (state.status !== "ready") return false;
  const ready = state;
  set({ ...state, status: "installing" }); // once: the quit that follows must not start it again
  if (IS_WIN) {
    // /S: silent, per-user install over the current one; --force-run: reopen the app afterwards.
    spawn(ready.app, relaunch ? ["/S", "--force-run"] : ["/S"], { detached: true, stdio: "ignore" }).unref();
    if (relaunch) app.quit();
    return true;
  }
  const bundle = currentBundle();
  const next = ready.app;
  const backup = `${bundle}.old`;
  // The update lands under its own bundle name (OpenUncensored.app since 0.1.8), so a copy installed
  // as "Open Uncensored.app" is replaced by the renamed one rather than keeping the old file name.
  const target = path.join(path.dirname(bundle), path.basename(next));
  const script = path.join(app.getPath("userData"), "update", "install.sh");
  // Paths go in as arguments, never into the script text.
  fs.writeFileSync(
    script,
    [
      "#!/bin/sh",
      'pid="$1"; bundle="$2"; next="$3"; backup="$4"; target="$5"; reopen="$6"',
      'while kill -0 "$pid" 2>/dev/null; do sleep 0.2; done',
      // The slow copy goes next to the app first, so an interrupted one leaves the old app in place;
      // then two renames swap them.
      'staged="$target.new"; rm -rf "$staged"',
      '/usr/bin/ditto "$next" "$staged" || { rm -rf "$staged"; exit 1; }',
      'rm -rf "$backup"',
      'mv "$bundle" "$backup" || { rm -rf "$staged"; exit 1; }',
      '[ "$target" = "$bundle" ] || rm -rf "$target"',
      'if mv "$staged" "$target"; then rm -rf "$backup"; else rm -rf "$staged"; mv "$backup" "$bundle"; target="$bundle"; fi',
      '/usr/bin/xattr -dr com.apple.quarantine "$target" 2>/dev/null',
      'rm -rf "$(dirname "$next")"',
      '[ "$reopen" = 1 ] && /usr/bin/open "$target"',
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  spawn("/bin/sh", [script, String(process.pid), bundle, next, backup, target, relaunch ? "1" : "0"], {
    detached: true,
    stdio: "ignore",
  }).unref();
  if (relaunch) app.quit();
  return true;
}

/** The app is quitting: put a downloaded update in place, without reopening (not at shutdown or sign out). */
function installOnQuit() {
  if (endingSession || state.status !== "ready") return false;
  return install({ relaunch: false });
}

/** The computer is shutting down or signing out: leave a downloaded update for the next quit or idle spell. */
function sessionEnding() {
  endingSession = true;
}

// isBusy(): is an agent task or a chat reply running? Then the app never relaunches by itself.
function start({ isBusy = () => false } = {}) {
  if (!canSelfUpdate()) return;
  setTimeout(checkNow, 10_000);
  setInterval(checkNow, CHECK_EVERY_MS).unref?.();
  const { powerMonitor } = require("electron");
  powerMonitor.on("shutdown", sessionEnding); // Mac and Linux; Windows reports it on the window (main.cjs)
  setInterval(() => {
    if (state.status !== "ready" || endingSession || isBusy()) return;
    if (powerMonitor.getSystemIdleTime() < IDLE_INSTALL_S) return;
    console.log(`update: idle for ${IDLE_INSTALL_S} s with nothing running, relaunching into ${state.version}`);
    install({ relaunch: true });
  }, IDLE_POLL_MS).unref?.();
}

module.exports = {
  start,
  checkNow,
  install,
  installOnQuit,
  sessionEnding,
  getState: () => state,
  onChange: (fn) => {
    listeners.push(fn);
    return () => (listeners = listeners.filter((l) => l !== fn));
  },
};
