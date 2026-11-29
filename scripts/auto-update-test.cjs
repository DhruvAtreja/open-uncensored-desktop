// Automatic update install test (2026-11-26). A build of this code with a lower version than the
// latest release is launched with its own data folder; once it has downloaded the latest release
// ("Relaunch to update" shows), nobody clicks anything:
//   quit: the app is quit, and the update must be installed with the app NOT reopened;
//   idle: the app is left alone, and it must relaunch into the update. A packaged app ignores
//         OU_UPDATE_IDLE_S (dev builds only), so the test makes the app's idle clock report a long idle
//         spell instead of waiting the real 15 minutes.
// Windows CI runs both (.github/workflows/windows.yml, auto_update_test=true); on a Mac the quit mode
// runs against a copy of the app in a writable folder.
//
//   node scripts/auto-update-test.cjs <app dir (Windows) or .app (Mac)> <want version> <out dir> <quit|idle>
const { _electron } = require("playwright");
const { execSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const [where, want, out, mode] = process.argv.slice(2);
if (!where || !want || !out || !["quit", "idle"].includes(mode)) {
  console.error("usage: auto-update-test.cjs <app> <want version> <out dir> <quit|idle>");
  process.exit(2);
}
const IS_WIN = process.platform === "win32";
const exe = IS_WIN ? path.join(where, "OpenUncensored.exe") : path.join(where, "Contents", "MacOS", "OpenUncensored");
fs.mkdirSync(out, { recursive: true });
const log = (...a) => {
  console.log(a.join(" "));
  fs.appendFileSync(path.join(out, `auto-update-${mode}.log`), a.join(" ") + "\n");
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function version() {
  if (IS_WIN) {
    return execSync(`powershell -NoProfile -Command "(Get-Item '${exe}').VersionInfo.ProductVersion"`).toString().trim();
  }
  return execSync(`/usr/libexec/PlistBuddy -c "Print CFBundleShortVersionString" "${path.join(where, "Contents", "Info.plist")}"`)
    .toString()
    .trim();
}

function running() {
  if (IS_WIN) return /OpenUncensored\.exe/i.test(execSync('tasklist /FI "IMAGENAME eq OpenUncensored.exe" /NH').toString());
  try {
    execSync(`pgrep -f "${exe}"`);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(test, ms) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      if (test()) return true;
    } catch {}
    await sleep(3000);
  }
  return false;
}

(async () => {
  const before = version();
  log("installed before:", before, "| want:", want, "| mode:", mode);
  const app = await _electron.launch({
    executablePath: exe,
    args: [`--user-data-dir=${path.join(out, `data-${mode}`)}`],
    timeout: 90_000,
  });
  const win = await app.firstWindow();
  // Packaged apps ignore OU_UPDATE_IDLE_S, so the idle clock is set from here: no idle time until the
  // update is ready, so it never installs before the test is watching (a CI runner has had no input since boot).
  const setIdle = (seconds) =>
    app.evaluate(({ powerMonitor }, s) => {
      powerMonitor.getSystemIdleTime = () => s;
    }, seconds);
  await setIdle(0);
  // The updater checks 10 s after launch, then downloads the release. Its state is read the way the
  // sidebar reads it (window.ou.getUpdate), since a copy with no key shows the key screen, not the sidebar.
  const t0 = Date.now();
  let st = {};
  while (Date.now() - t0 < 420_000) {
    st = (await win.evaluate(() => window.ou.getUpdate()).catch(() => ({}))) || {};
    if (st.status === "ready" || st.status === "error") break;
    await sleep(3000);
  }
  if (st.status !== "ready") throw new Error(`update never became ready: ${JSON.stringify(st)}`);
  await win.screenshot({ path: path.join(out, `auto-update-${mode}-ready.png`) }).catch(() => {});
  log(`update ${st.version} downloaded and ready after ${Math.round((Date.now() - t0) / 1000)} s; nothing is clicked`);

  if (mode === "quit") {
    await app.evaluate(({ app }) => app.quit()).catch(() => {});
    await app.close().catch(() => {});
    const updated = await waitFor(() => version().startsWith(want), 180_000);
    log("installed after quit:", version());
    await sleep(15_000);
    const reopened = running();
    log("reopened after quit (should be false):", reopened);
    const ok = updated && !reopened;
    log(ok ? "PASS install on quit" : "FAIL install on quit");
    process.exit(ok ? 0 : 1);
  }

  // idle: no input for an hour as far as the app can tell; it checks once a minute and relaunches itself
  await setIdle(3600);
  const updated = await waitFor(() => version().startsWith(want), 240_000);
  log("installed after idle:", version());
  await app.close().catch(() => {});
  const reopened = await waitFor(running, 60_000);
  log("running the new version:", reopened);
  const ok = updated && reopened;
  log(ok ? "PASS install when idle" : "FAIL install when idle");
  process.exit(ok ? 0 : 1);
})().catch((e) => {
  log("FATAL", e.stack || String(e));
  process.exit(2);
});
