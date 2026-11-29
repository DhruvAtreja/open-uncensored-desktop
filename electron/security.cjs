// Which page may live in the app window and talk to the main process.
//
// The window holds window.ou (preload.cjs): the API key, saved conversations and the coding agent, which
// runs commands with full access. So only the app's own page may be loaded in it and use that bridge:
//   * in-window navigation goes only to the app's dist/index.html (and, in development builds, to the
//     exact origin of OU_DEV_URL); web links open in the system browser, anything else is dropped;
//   * every IPC handler first checks that the message came from the main frame of that page;
//   * the page gets no browser permissions beyond the ones it uses.
// Up to 0.1.49 any file:// page or any URL starting with "http://localhost" (which includes
// http://localhost.attacker.com/) could load in the window, and a model-written markdown link was enough.
// Plain Node, no Electron import, so scripts/security-test.cjs can check the rules directly.
const path = require("node:path");
const { fileURLToPath } = require("node:url");

const parse = (raw) => {
  try {
    return new URL(String(raw));
  } catch {
    return null;
  }
};

/** http: and https: URLs, the only ones handed to the system browser. */
function isWebUrl(raw) {
  const u = parse(raw);
  return Boolean(u && (u.protocol === "http:" || u.protocol === "https:"));
}

/**
 * The rules for one build. indexFile: absolute path of dist/index.html. devUrl: OU_DEV_URL, which the
 * caller passes only when the app is not packaged.
 */
function appPagePolicy({ indexFile, devUrl = null, platform = process.platform }) {
  const win = platform === "win32";
  const paths = win ? path.win32 : path.posix;
  const index = paths.resolve(indexFile);
  const sameFile = win ? (a, b) => a.toLowerCase() === b.toLowerCase() : (a, b) => a === b;
  const dev = devUrl ? parse(devUrl) : null;
  const devOrigin = dev && (dev.protocol === "http:" || dev.protocol === "https:") ? dev.origin : null;

  /** The app's own page: the index.html file URL exactly (no host, no query), or the dev server's origin. */
  function isAppPage(raw) {
    const u = parse(raw);
    if (!u) return false;
    if (u.protocol === "file:") {
      if (u.host !== "" || u.search !== "") return false; // file://host/... is a network (UNC) path on Windows
      let file;
      try {
        file = fileURLToPath(u, { windows: win });
      } catch {
        return false; // encoded slashes and other paths that are not plain files
      }
      return sameFile(paths.resolve(file), index);
    }
    return Boolean(devOrigin && u.origin === devOrigin);
  }

  /** An IPC message from the main frame of the app's own page (not a subframe, not another page). */
  function isAppSender(event) {
    try {
      const frame = event && event.senderFrame;
      return Boolean(frame && !frame.parent && isAppPage(frame.url));
    } catch {
      return false; // the frame is gone
    }
  }

  return { isAppPage, isAppSender, devOrigin };
}

/**
 * Makes every handler registered on ipcMain (handle, handleOnce, on, once...) check its sender first, so
 * no channel can be added without the check. A refused invoke rejects in the page; a refused message is
 * dropped. Called once, before any handler is registered.
 */
function guardIpc(ipcMain, isAppSender, log = console.warn) {
  const refused = (channel, event) => {
    let from = "no frame";
    try {
      if (event.senderFrame) from = event.senderFrame.url;
    } catch {}
    log(`ipc: refused "${channel}" from ${from}`);
  };
  for (const method of ["handle", "handleOnce"]) {
    const original = ipcMain[method].bind(ipcMain);
    ipcMain[method] = (channel, fn) =>
      original(channel, (event, ...args) => {
        if (!isAppSender(event)) {
          refused(channel, event);
          throw new Error("Refused: this page may not use the app.");
        }
        return fn(event, ...args);
      });
  }
  for (const method of ["on", "addListener", "once", "prependListener", "prependOnceListener"]) {
    const original = ipcMain[method].bind(ipcMain);
    ipcMain[method] = (channel, fn) => {
      const guarded = (event, ...args) => (isAppSender(event) ? fn(event, ...args) : refused(channel, event));
      guarded.listener = fn; // removeListener(channel, fn) still finds it
      return original(channel, guarded);
    };
  }
}

// The browser permissions the app's page uses: fullscreen, for the video player's fullscreen button.
// Pasting reads the paste event and copying goes through the main process, so no clipboard permission.
const ALLOWED_PERMISSIONS = new Set(["fullscreen"]);

module.exports = { isWebUrl, appPagePolicy, guardIpc, ALLOWED_PERMISSIONS };
