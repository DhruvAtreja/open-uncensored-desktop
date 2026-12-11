// Electron main process: the window, the API key (a user-only file in the data folder), saved
// conversations, and the coding agent, which is the open source Codex CLI pointed at the
// OpenUncensored API (it speaks the Responses API, which the router serves at /v1/responses).
const { app, BrowserWindow, Menu, ShareMenu, Tray, clipboard, dialog, ipcMain, nativeImage, nativeTheme, powerMonitor, safeStorage, session, shell } = require("electron");
const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");
const updater = require("./updater.cjs");
const { ALLOWED_PERMISSIONS, appPagePolicy, guardIpc, isWebUrl } = require("./security.cjs");
const { hasOddChars, safeFileName } = require("./plain-path.cjs");
const { trimApprovalFields, estimateTokens } = require("./relay-body.cjs");
const { turnReadWeb, createStreamGuard } = require("./agent-guard.cjs");
const { createRunWatch } = require("./run-watch.cjs");
const ext = require("./extensions.cjs");

// The app was called "Open Uncensored" until 0.1.8. Electron names the data folder and the
// Keychain entry that encrypts the saved key ("<name> Safe Storage") after app.name, so it
// keeps the old name internally: renaming it would lose every user's key and conversations.
// Everything the user sees says OpenUncensored (bundle name, menus, About panel, window).
const DISPLAY_NAME = "OpenUncensored";
app.setName("Open Uncensored");
app.setAboutPanelOptions({ applicationName: DISPLAY_NAME });
// One running copy: opening the app again (Start menu, desktop shortcut, Dock) shows the one that is
// running, which on Windows may be hidden in the tray.
const primary = app.requestSingleInstanceLock();
if (!primary) app.quit();

// Straight to the router: openuncensored.com/api/v1 goes through the website, which ends a request that has
// sent nothing for 120 s (long non-streamed answers, slow images). That URL still works for older versions.
// OU_DEV_API (development builds only) points the app at a local stand-in, for tests that break requests.
const API = (!app.isPackaged && process.env.OU_DEV_API) || "https://api.openuncensored.com/v1";
const data = (...p) => path.join(app.getPath("userData"), ...p);

// The app's page, and the only one allowed in the window or to use the IPC handlers (security.cjs).
// OU_DEV_URL (a Vite dev server) works in development builds only: in a packaged app, anyone who could set
// its launch environment would otherwise load their own page with the key and the agent behind it.
const INDEX_FILE = path.join(__dirname, "..", "dist", "index.html");
const DEV_URL = (!app.isPackaged && process.env.OU_DEV_URL) || null;
const appPage = appPagePolicy({ indexFile: INDEX_FILE, devUrl: DEV_URL });

// ---------------------------------------------------------------------------- key

// The key lives in a file only this user can read (mode 0600 in the app's data folder), the way
// CLI tools keep API keys. Up to 0.1.8 it was encrypted with the macOS Keychain, but the app is
// not signed with a stable Developer ID, so every update looked like a new app and macOS asked
// for the login password again. A key saved by an older version (key.bin) is decrypted once,
// which is the last Keychain prompt, moved to the plain file, and the old file removed.
const KEY_FILE = "api-key";
const LEGACY_KEY_FILE = "key.bin";
let keyCache;

// On Windows a saved key is encrypted for the user account (DPAPI through safeStorage, which never prompts), so a
// program that only reads files cannot take it (advisory GHSA-wwm9-6q5v-53g5). On macOS it stays a user-only file:
// the Keychain would ask for the login password after every update, as above.
const SEALED = "dpapi:";
const seal = (key) => (IS_WIN && safeStorage.isEncryptionAvailable() ? SEALED + safeStorage.encryptString(key).toString("base64") : key);
const unseal = (text) => (text.startsWith(SEALED) ? safeStorage.decryptString(Buffer.from(text.slice(SEALED.length), "base64")) : text);

function saveKeyFile(key) {
  const file = data(KEY_FILE);
  fs.writeFileSync(file, seal(key), { mode: 0o600 });
  fs.chmodSync(file, 0o600); // writeFileSync keeps the mode of a file that already exists
}

function readKey() {
  if (!app.isPackaged && process.env.OU_DEV_KEY) return process.env.OU_DEV_KEY; // development only
  if (keyCache !== undefined) return keyCache;
  try {
    const stored = fs.readFileSync(data(KEY_FILE), "utf8").trim();
    keyCache = (stored && unseal(stored).trim()) || null;
    if (keyCache && !stored.startsWith(SEALED) && seal(keyCache) !== keyCache) saveKeyFile(keyCache); // seal a plain one
    return keyCache;
  } catch {}
  try {
    const raw = fs.readFileSync(data(LEGACY_KEY_FILE));
    const key = safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(raw) : raw.toString("utf8");
    if (key) {
      saveKeyFile(key);
      fs.rmSync(data(LEGACY_KEY_FILE), { force: true });
    }
    keyCache = key || null;
  } catch {
    keyCache = null; // no key yet, or the user declined the one-time Keychain prompt
  }
  return keyCache;
}

// The key the app used before the current one (a promo key replacing a bought key, or the other way
// round), so Settings can switch back. Same plain file and permissions as the key itself.
const PREVIOUS_KEY_FILE = "api-key.previous";

function readPreviousKey() {
  try {
    const stored = fs.readFileSync(data(PREVIOUS_KEY_FILE), "utf8").trim();
    return (stored && unseal(stored).trim()) || null;
  } catch {
    return null;
  }
}

function savePreviousKey(key) {
  const file = data(PREVIOUS_KEY_FILE);
  if (!key) return fs.rmSync(file, { force: true });
  fs.writeFileSync(file, seal(key), { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

function writeKey(key) {
  keyCache = key || null;
  fs.rmSync(data(LEGACY_KEY_FILE), { force: true });
  if (!key) {
    fs.rmSync(data(KEY_FILE), { force: true });
    return;
  }
  saveKeyFile(key);
}

// ---------------------------------------------------------------------------- usage events
// A random install id (no name, email, key or prompts) and a handful of events: installed, opened,
// a key added, an agent task started. They show how many downloads become users; the website's
// privacy page lists them. Development builds send nothing.

let installIdCache = null;
let freshInstall = false;

function installId() {
  if (installIdCache) return installIdCache;
  try {
    installIdCache = fs.readFileSync(data("install-id"), "utf8").trim();
  } catch {}
  if (!installIdCache) {
    installIdCache = require("node:crypto").randomUUID();
    freshInstall = true;
    try {
      fs.writeFileSync(data("install-id"), installIdCache);
    } catch {}
  }
  return installIdCache;
}

function appEvent(event, props = {}) {
  if (!app.isPackaged) return;
  fetch("https://openuncensored.com/api/e", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Title": "OpenUncensored Desktop" },
    body: JSON.stringify({ event, vid: installId(), ref: "desktop-app", props: { version: app.getVersion(), platform: process.platform, ...props } }),
    signal: AbortSignal.timeout(5000),
  }).catch(() => {});
}

// ---------------------------------------------------------------------------- model list cache
// The last model list that loaded, kept on disk so the picker is never empty when the API cannot be
// reached at launch (on 2026-11-18 the app opened during a ~40 s API deploy and stayed blank). A file
// written by the main process, not localStorage, which Chromium flushes lazily and loses on a crash.
const MODELS_CACHE = "models-cache.json";

function readModelsCache() {
  try {
    const list = JSON.parse(fs.readFileSync(data(MODELS_CACHE), "utf8"));
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function writeModelsCache(list) {
  if (!Array.isArray(list) || list.length === 0) return;
  try {
    fs.writeFileSync(data(`${MODELS_CACHE}.tmp`), JSON.stringify(list));
    fs.renameSync(data(`${MODELS_CACHE}.tmp`), data(MODELS_CACHE));
  } catch {
    /* the next successful load writes it again */
  }
}

// The last balance the API reported, so the sidebar never opens on "–" (0.1.53: a Mac that launched the app
// at login, before its network was up, showed "–" until the next agent run finished). Stored with a hash of
// the key it belongs to, so a swapped or promo key never shows another key's balance.
const BALANCE_CACHE = "balance.json";
const keyTag = (key) => crypto.createHash("sha256").update(String(key)).digest("hex").slice(0, 16);

function readBalanceCache() {
  const key = readKey();
  if (!key) return null;
  try {
    const b = JSON.parse(fs.readFileSync(data(BALANCE_CACHE), "utf8"));
    return b && b.key === keyTag(key) && typeof b.usd === "number" ? { usd: b.usd, promo: b.promo === true, at: b.at } : null;
  } catch {
    return null;
  }
}

function writeBalanceCache(b) {
  const key = readKey();
  if (!key || !b || typeof b.usd !== "number" || !Number.isFinite(b.usd)) return;
  try {
    fs.writeFileSync(data(`${BALANCE_CACHE}.tmp`), JSON.stringify({ key: keyTag(key), usd: b.usd, promo: b.promo === true, at: Date.now() }));
    fs.renameSync(data(`${BALANCE_CACHE}.tmp`), data(BALANCE_CACHE));
  } catch {
    /* the next successful check writes it again */
  }
}

// ---------------------------------------------------------------------------- appearance

// Settings > Appearance: "dark" (the default), "light" or "system" (follows the OS), kept in theme.json.
// It sets nativeTheme.themeSource, which drives the page's prefers-color-scheme (the colours are tokens in
// src/styles.css), native dialogs and menus. It is applied before the window opens, so the first frame
// already has the right colours.
// theme.json is written only when the user clicks a choice in Settings (writeTheme, never at launch), so
// no file means nobody chose, and that is Dark. 0.1.51 defaulted to System but likewise saved only a
// click, so its users who never chose have no file and get Dark too; a saved "system" was a click.
const THEMES = new Set(["system", "light", "dark"]);
const THEME_FILE = "theme.json";
const DEFAULT_THEME = "dark";

function readTheme() {
  try {
    const { theme } = JSON.parse(fs.readFileSync(data(THEME_FILE), "utf8"));
    return THEMES.has(theme) ? theme : DEFAULT_THEME;
  } catch {
    return DEFAULT_THEME;
  }
}

function writeTheme(theme) {
  if (!THEMES.has(theme)) return readTheme();
  try {
    fs.writeFileSync(data(`${THEME_FILE}.tmp`), JSON.stringify({ theme }));
    fs.renameSync(data(`${THEME_FILE}.tmp`), data(THEME_FILE));
  } catch {
    /* still applied for this session */
  }
  nativeTheme.themeSource = theme;
  return theme;
}

// What the page paints under the window before it loads, and the Windows title bar buttons drawn over the
// right end of the header (the --color-ink and --color-fg-2 tokens of the theme in use).
const windowColors = () =>
  nativeTheme.shouldUseDarkColors ? { background: "#181818", symbols: "#b8b8b8" } : { background: "#ffffff", symbols: "#404040" };

function paintWindows() {
  const { background, symbols } = windowColors();
  for (const win of BrowserWindow.getAllWindows()) {
    win.setBackgroundColor(background);
    if (IS_WIN) win.setTitleBarOverlay({ color: background, symbolColor: symbols, height: 52 });
  }
}

// ---------------------------------------------------------------------------- conversations

// Every chat lives in conversations.json. Up to 0.1.25 it was rewritten in place on every agent event,
// so a blue screen or power cut during a write left a cut-off file, which loaded as "no chats" and was
// then saved over: every chat gone. Now:
//  - writes go to a temp file that is flushed to disk, then renamed over the real one, so a crash
//    leaves either the old file or the new one, never half of one;
//  - the previous file is kept as conversations.json.bak and loaded when the main one is unreadable;
//  - an unreadable file is never overwritten: it is moved aside as conversations.unreadable-<time>.json;
//  - writes happen at most once a second (the last state always lands), and at once when the app quits.
const CONVOS = "conversations.json";
const CONVOS_BAK = "conversations.json.bak";
const CONVOS_TMP = "conversations.json.tmp";
const SAVE_EVERY_MS = 1000;

function parseConversations(file) {
  try {
    const list = JSON.parse(fs.readFileSync(data(file), "utf8"));
    return Array.isArray(list) ? list : null;
  } catch {
    return null;
  }
}

function readConversations() {
  flushConversations(); // a save still waiting must not be lost when the page reloads
  const main = parseConversations(CONVOS);
  if (main) return main;
  if (fs.existsSync(data(CONVOS))) {
    // Cut off or damaged: keep it for recovery instead of ever writing over it.
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
    try {
      fs.renameSync(data(CONVOS), data(`conversations.unreadable-${stamp}.json`));
    } catch {
      /* left in place; the next save replaces it with a full file through the temp file */
    }
  }
  return parseConversations(CONVOS_BAK) ?? [];
}

let pendingConversations = null;
let saveTimer = null;

function flushConversations() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
  if (!pendingConversations) return;
  const list = pendingConversations;
  pendingConversations = null;
  try {
    const fd = fs.openSync(data(CONVOS_TMP), "w");
    try {
      fs.writeSync(fd, JSON.stringify(list));
      fs.fsyncSync(fd); // on disk before it replaces anything
    } finally {
      fs.closeSync(fd);
    }
    if (parseConversations(CONVOS)) fs.renameSync(data(CONVOS), data(CONVOS_BAK));
    fs.renameSync(data(CONVOS_TMP), data(CONVOS));
  } catch (e) {
    console.error("could not save conversations", e);
  }
}

function writeConversations(list) {
  if (!Array.isArray(list)) return;
  pendingConversations = list;
  if (!saveTimer) saveTimer = setTimeout(flushConversations, SAVE_EVERY_MS);
}

// ---------------------------------------------------------------------------- agent (Codex)

const IS_WIN = process.platform === "win32";

// The Codex CLI for this platform, from the matching @openai/codex-<os>-<arch> package (npm installs
// only the one for the machine that builds the app, so each platform's build carries its own).
function codexBinary() {
  const arm = process.arch === "arm64";
  const [pkg, triple] = IS_WIN
    ? [arm ? "codex-win32-arm64" : "codex-win32-x64", arm ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc"]
    : [arm ? "codex-darwin-arm64" : "codex-darwin-x64", arm ? "aarch64-apple-darwin" : "x86_64-apple-darwin"];
  const base = app.isPackaged
    ? path.join(process.resourcesPath, "app.asar.unpacked", "node_modules", "@openai", pkg, "vendor", triple)
    : path.join(__dirname, "..", "node_modules", "@openai", pkg, "vendor", triple);
  return { bin: path.join(base, "bin", IS_WIN ? "codex.exe" : "codex"), toolsDir: path.join(base, "codex-path") };
}

// The image generation tool (image-tool.cjs), an MCP server the agent can call. It runs on the app's
// own Electron binary in Node mode; packaged, it sits unpacked next to app.asar (see asarUnpack).
function imageToolPath() {
  return path.join(__dirname, "image-tool.cjs").replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
}

// The video tool (video-tool.cjs): image-to-video clips through the OpenUncensored API, unpacked like the image tool.
function videoToolPath() {
  return path.join(__dirname, "video-tool.cjs").replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
}

// The web tool (web-tool.cjs): web_search through the OpenUncensored API, read_page fetched locally.
function webToolPath() {
  return path.join(__dirname, "web-tool.cjs").replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
}

// A private Codex home, so the app never touches the user's own ~/.codex setup. Our own system
// prompt (agent-prompt.md) replaces Codex's, and Codex's extras (skills, including the user's
// personal ones, memories, goals, sub-agents, apps, OpenAI-hosted tools) are switched off.
function codexHome() {
  const home = data("codex");
  fs.mkdirSync(home, { recursive: true });
  const prompt = path.join(home, "agent-prompt.md");
  // On Windows, Codex runs commands in PowerShell; say so up front, or models reach for bash
  // syntax (heredocs, cat > file) first and only switch after a failed command.
  const windowsNote = IS_WIN
    ? "\n\n# This computer\n\nThe user is on Windows. Your shell commands run in PowerShell, not bash: use PowerShell syntax " +
      "(Set-Content, Get-ChildItem, here-strings @' '@), and Windows paths. Do not use bash heredocs (<<EOF), cat > file or && chains " +
      "that PowerShell 5 rejects; to write a file, pipe a here-string to Set-Content (@'...'@ | Set-Content -Path f -Encoding utf8).\n"
    : "";
  // The user's own skills (Settings > Skills, extensions.cjs): listed with their paths for the agent to read.
  fs.writeFileSync(prompt, fs.readFileSync(path.join(__dirname, "agent-prompt.md"), "utf8") + windowsNote + ext.skillsPrompt(ext.listSkills(skillsDir())));
  fs.writeFileSync(
    path.join(home, "config.toml"),
    [
      'model_provider = "openuncensored"',
      'approval_policy = "never"',
      // Full access: the agent starts in the conversation's folder but can read, edit and run
      // anything the user's account can, network included (the user's choice for this app).
      'sandbox_mode = "danger-full-access"',
      `model_instructions_file = ${JSON.stringify(prompt)}`,
      "include_permissions_instructions = false",
      "",
      "[skills]",
      "include_instructions = false",
      "",
      "[features]",
      "apps = false",
      "goals = false",
      "memories = false",
      "multi_agent = false",
      "image_generation = false",
      // Our models read text only: an image the agent opens would reach them as base64 text.
      "view_image = false",
      "standalone_web_search = false",
      "request_permissions_tool = false",
      "",
      "[tools.experimental_request_user_input]",
      "enabled = false",
      "",
      "[model_providers.openuncensored]",
      'name = "OpenUncensored"',
      `base_url = "${API}"`,
      'env_key = "OU_API_KEY"',
      'wire_api = "responses"',
      // Names the app in the request log, so agent traffic from here is told apart from other Codex users.
      // The install id too: a promo code key works only in the install that redeemed it (router PROMO_*).
      `http_headers = { "X-Title" = "OpenUncensored Desktop", "X-OU-Install" = "${installId()}" }`,
      "",
      // generate_image / list_image_models: pictures from the uncensored image models, saved into
      // the conversation's folder (OU_IMAGE_DIR) and billed to the same key.
      "[mcp_servers.images]",
      `command = ${JSON.stringify(process.execPath)}`,
      `args = [${JSON.stringify(imageToolPath())}]`,
      'env = { ELECTRON_RUN_AS_NODE = "1" }',
      'env_vars = ["OU_API_KEY", "OU_API_BASE", "OU_IMAGE_DIR", "OU_INSTALL_ID"]',
      "startup_timeout_sec = 20",
      "tool_timeout_sec = 300",
      "",
      // generate_video / list_video_models: a picture animated into a short clip (image to video). The call
      // waits for the clip (1 to 4 minutes, given up after 10) and saves the MP4 next to the images.
      "[mcp_servers.videos]",
      `command = ${JSON.stringify(process.execPath)}`,
      `args = [${JSON.stringify(videoToolPath())}]`,
      'env = { ELECTRON_RUN_AS_NODE = "1" }',
      'env_vars = ["OU_API_KEY", "OU_API_BASE", "OU_IMAGE_DIR", "OU_INSTALL_ID"]',
      "startup_timeout_sec = 20",
      "tool_timeout_sec = 900",
      "",
      // web_search / read_page: Brave results through our API (billed to the same key) and local page reading.
      "[mcp_servers.web]",
      `command = ${JSON.stringify(process.execPath)}`,
      `args = [${JSON.stringify(webToolPath())}]`,
      'env = { ELECTRON_RUN_AS_NODE = "1" }',
      'env_vars = ["OU_API_KEY", "OU_API_BASE", "OU_INSTALL_ID"]',
      "startup_timeout_sec = 20",
      "tool_timeout_sec = 60",
      "",
      // The user's own plugins (Settings > Plugins, extensions.cjs): MCP servers; their secrets come by environment.
      ext.pluginsToml(ext.listPlugins(pluginsFile()), { isWin: IS_WIN }),
    ].join("\n"),
  );
  return home;
}

// ---------------------------------------------------------------------------- skills and plugins
// Settings > Skills and Settings > Plugins (extensions.cjs). Plugin secrets (environment values, URL tokens) are
// encrypted with the OS keychain like the old key file; without it they are only base64 (never shown again).
const skillsDir = () => data("skills");
const pluginsFile = () => data("plugins.json");
const crypt = {
  encrypt: (v) => (safeStorage.isEncryptionAvailable() ? "k:" + safeStorage.encryptString(v).toString("base64") : "p:" + Buffer.from(v).toString("base64")),
  decrypt: (v) =>
    v.startsWith("k:") ? safeStorage.decryptString(Buffer.from(v.slice(2), "base64")) : Buffer.from(v.slice(2), "base64").toString("utf8"),
};

// runId -> { child, threadId, exited: Promise that settles when the process is gone }
const runs = new Map();

// A stalled run (run-watch.cjs) is ended and started again from the saved conversation, once; a second stall
// ends the turn with STALL_MESSAGE. Development builds can shorten the wait to test it.
const STALL_MS = (!app.isPackaged && Number(process.env.OU_DEV_STALL_MS)) || 120_000;
const STALL_CHECK_MS = Math.min(15_000, Math.max(1000, Math.floor(STALL_MS / 4)));
const MAX_STALL_RESTARTS = 1;
const STALL_CONTINUE = "Continue.";
const STALL_MESSAGE = "The agent stopped responding, so this task was ended. Send your message again to continue.";
// Runs the user stopped: never started again (stall restart, busy-conversation retry), even when the Stop
// lands between one process ending and the next starting.
const stoppedRuns = new Set();

// ---------------------------------------------------------------------------- live text
// Codex's JSON events carry a reply only when it is complete, so up to 0.1.42 the app showed nothing
// while the model wrote and then the whole reply at once. The agent's API requests now go through this
// relay on 127.0.0.1: it forwards each request to the API (unchanged but for the shell tool's unused
// approval fields, see relay-body.cjs), passes the response back byte for byte, and on the way reports the
// streamed text and reasoning to the window ("live.*" events). The key stays in Codex's own Authorization
// header; the relay adds nothing, so it is useless to anyone else.
//
// It also reports each reply request's estimated size ("live.size"): when the user switches model, the
// window says the next reply reads the whole conversation again (the new model has none of it cached).

const relayRuns = new Map(); // runId -> { send(event), watch } for runs whose requests go through the relay
let relayPort = null; // Promise of the port, or of null when the relay could not start

// A relay request gives up when the API has sent nothing for this long: no response yet (the router answers
// in seconds; reading a ~1M-token prompt takes a couple of minutes) or no next bytes of a streaming reply.
// Codex then retries, as it does when a connection breaks, instead of waiting forever on a connection that
// died (a network change, a laptop that slept) while the window shows "Thinking".
const RELAY_QUIET_MS = (!app.isPackaged && Number(process.env.OU_DEV_RELAY_QUIET_MS)) || 300_000;
const relayInflight = new Set(); // abort() of every relay request in progress (aborted on wake from sleep)

// The prompt Codex sends when it compacts a long conversation: its summary is not a reply, so it is not shown.
const COMPACTION_MARKER = Buffer.from("CONTEXT CHECKPOINT COMPACTION");
const HOP_HEADERS = new Set(["host", "connection", "keep-alive", "content-length", "transfer-encoding", "accept-encoding", "content-encoding", "upgrade"]);

function startRelay() {
  relayPort ??= new Promise((resolve) => {
    // Every request gets an answer: an exception in the relay used to leave Codex waiting on a request that
    // would never be answered, with nothing on the wire for the API to see.
    const server = http.createServer((req, res) =>
      relayRequest(req, res).catch((e) => {
        console.error("live text relay request failed", e);
        try {
          if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "The app could not forward this request." } }));
          else res.destroy();
        } catch {
          res.destroy();
        }
      }),
    );
    server.on("error", (e) => {
      console.error("live text relay failed", e);
      resolve(null); // runs then talk to the API directly, as before
    });
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
  return relayPort;
}

async function relayRequest(req, res) {
  // Paths look like /<runId>/responses: the run id says which conversation the text belongs to.
  const [, runId, ...rest] = (req.url || "").split("/");
  if (!runId || !rest.length) {
    res.writeHead(404).end();
    return;
  }
  const relayed = relayRuns.get(runId);
  // Only a run's own token opens the relay (any local program could otherwise spend the key through it).
  const auth = req.headers.authorization || "";
  if (!relayed || !relayed.token || auth !== `Bearer ${relayed.token}`) {
    for await (const _ of req); // drain the body
    res.writeHead(relayed ? 401 : 410, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: relayed ? "This request does not belong to an agent run of this app." : "This agent run has ended." } }));
    return;
  }
  const send = relayed?.send;
  const ended = relayed ? relayed.watch.requestStarted() : () => {}; // the run is waiting on the model
  const ctrl = new AbortController();
  let quietTimer = null;
  let quiet = false;
  const hush = () => {
    clearTimeout(quietTimer);
    quietTimer = setTimeout(() => {
      quiet = true;
      ctrl.abort();
    }, RELAY_QUIET_MS);
  };
  const abort = () => ctrl.abort();
  relayInflight.add(abort);
  try {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = req.method === "POST" ? trimApprovalFields(Buffer.concat(chunks)) : Buffer.concat(chunks);
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) if (!HOP_HEADERS.has(k) && v !== undefined) headers[k] = v;
    headers.authorization = `Bearer ${relayed.key}`; // the run's token stays here, the API gets the account key
    res.on("close", () => !res.writableFinished && ctrl.abort()); // Codex gave up or was stopped
    hush();
    let upstream;
    try {
      upstream = await fetch(`${API}/${rest.join("/")}`, {
        method: req.method,
        headers,
        body: ["GET", "HEAD"].includes(req.method) ? undefined : body,
        signal: ctrl.signal,
      });
    } catch {
      // 502 and 504 are errors Codex retries.
      if (!res.headersSent) res.writeHead(quiet ? 504 : 502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: quiet ? "The OpenUncensored API did not answer in time." : "Could not reach the OpenUncensored API." } }));
      return;
    }
    hush();
    const out = {};
    upstream.headers.forEach((v, k) => !HOP_HEADERS.has(k) && (out[k] = v));
    res.writeHead(upstream.status, out);
    // Only replies stream into the window: not errors, and not the summary of a compaction.
    const reply = send && req.method === "POST" && /\/responses$/.test(req.url) && !body.includes(COMPACTION_MARKER);
    const tee = reply && upstream.ok;
    // Every reply's tool calls are checked before Codex acts on them (agent-guard.cjs): none may carry the key, and
    // in a turn that read a web page, none may do what a page has no business asking for.
    const guard =
      req.method === "POST" && /\/responses$/.test(req.url) && /event-stream/i.test(upstream.headers.get("content-type") || "")
        ? createStreamGuard({
            readWeb: ((r) => {
              if (!app.isPackaged && process.env.OU_DEV_GUARD_LOG) {
                let items = [];
                try {
                  items = (JSON.parse(body.toString("utf8")).input || []).map((i) => `${i.type}:${i.role || ""}${i.namespace ? i.namespace + "/" : ""}${i.name || ""}`);
                } catch {}
                console.warn(`guard turn readWeb=${r} items=${items.slice(-8).join(" ")}`);
              }
              return r;
            })(turnReadWeb(body)),
            secrets: [relayed.key, relayed.token],
            blocked: (tool, why, args) => {
              console.warn(`agent call stopped (${tool}): it ${why}`);
              if (!app.isPackaged && process.env.OU_DEV_GUARD_LOG) console.warn(`  call: ${String(args).slice(0, 400)}`);
              send?.({ type: "agent.guard", tool, why });
            },
          })
        : null;
    const guardText = guard ? new TextDecoder() : null;
    if (reply) send({ type: "live.size", tokens: estimateTokens(body) });
    if (tee) send({ type: "live.reset" });
    const decoder = new TextDecoder();
    let pending = "";
    try {
      for await (const chunk of upstream.body ?? []) {
        hush();
        relayed?.watch.activity();
        if (tee) {
          pending += decoder.decode(chunk, { stream: true });
          const lines = pending.split("\n");
          pending = lines.pop();
          for (const line of lines) {
            if (!line.startsWith("data: ")) continue;
            let ev;
            try {
              ev = JSON.parse(line.slice(6));
            } catch {
              continue;
            }
            if (typeof ev?.delta !== "string" || !ev.delta) continue;
            if (ev.type === "response.output_text.delta") send({ type: "live.text", text: ev.delta });
            else if (ev.type === "response.reasoning_summary_text.delta" || ev.type === "response.reasoning_text.delta") send({ type: "live.reasoning", text: ev.delta });
          }
        }
        if (guard) {
          const out = guard.push(guardText.decode(chunk, { stream: true }));
          if (out) res.write(out);
        } else res.write(chunk);
      }
      if (guard) {
        const rest = guard.push(guardText.decode()) + guard.end();
        if (rest) res.write(rest);
      }
      res.end();
    } catch {
      res.destroy(); // Codex sees the stream break and retries, as it would on a direct connection
    }
  } finally {
    clearTimeout(quietTimer);
    relayInflight.delete(abort);
    ended();
  }
}

// Stops an agent run and everything it started. On Windows a child process only dies by itself, so
// the commands and the image tool the agent launched lived on, and since they inherit its output pipe,
// the run never looked finished: the conversation spun forever, and the next message failed with
// "thread ... already has an active writer" because the old run still held the conversation.
function killRun(run) {
  if (!run || run.child.exitCode !== null || run.child.signalCode !== null) return;
  if (IS_WIN) {
    try {
      spawn("taskkill", ["/pid", String(run.child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", () => run.child.kill());
    } catch {
      run.child.kill();
    }
  } else {
    run.child.kill("SIGINT"); // lets the agent save the conversation
    setTimeout(() => run.child.exitCode === null && run.child.signalCode === null && run.child.kill("SIGKILL"), 3000);
  }
}

const within = (promise, ms) => Promise.race([promise, new Promise((r) => setTimeout(r, ms))]);

// Before a conversation runs again, any earlier run of it must be gone: two runs cannot share one.
async function endRunsOf(threadId) {
  const old = [...runs.values()].filter((r) => r.threadId === threadId);
  old.forEach(killRun);
  await within(Promise.all(old.map((r) => r.exited)), 8000);
}

// Each model's context window and whether it reads images, from the public model list. Codex has no
// metadata for our models, so without this it guesses a window and compacts the conversation too late
// (or never), and it cannot know which models can look at a picture.
let modelFacts = null;
async function modelInfo(model) {
  if (!modelFacts) {
    try {
      const res = await fetch(`${API}/models`, { headers: { "X-Title": "OpenUncensored Desktop" }, signal: AbortSignal.timeout(5000) });
      const body = await res.json();
      modelFacts = Object.fromEntries((body.data || []).map((m) => [m.id, { window: m.context_length, vision: (m.tags || []).includes("vision") }]));
    } catch {
      return {}; // try again next run
    }
  }
  return modelFacts[model] || {};
}

async function startAgent(win, { runId, threadId, prompt, cwd, model }) {
  const key = readKey();
  if (!key) return { error: "Add an API key first." };
  const { bin, toolsDir } = codexBinary();
  const args = ["exec", "--json", "--skip-git-repo-check", "-m", model, "-C", cwd];
  const { window, vision } = await modelInfo(model);
  // Models that read images (tagged vision in the API) get the agent's image viewer, so the agent can
  // look at attached pictures and ones it made. For the rest it stays off: our router would replace
  // the picture with a note, and the agent would only waste a step.
  if (vision) args.push("-c", "features.view_image=true");
  if (window) {
    // Compact at 70% of the window, and by 250K tokens at most so long sessions stay cheap.
    const compactAt = Math.min(Math.floor(window * 0.7), 250000);
    args.push("-c", `model_context_window=${window}`, "-c", `model_auto_compact_token_limit=${compactAt}`);
  }
  // Through the live text relay when it is up; straight to the API (whole replies only) when it is not.
  const port = await startRelay();
  if (port) args.push("-c", `model_providers.openuncensored.base_url="http://127.0.0.1:${port}/${runId}"`);
  const base = [...args]; // everything but the conversation and the prompt
  if (threadId) args.push("resume", threadId, prompt);
  else args.push(prompt);
  if (threadId) await endRunsOf(threadId);
  const send = (event) => !win.isDestroyed() && win.webContents.send("agent:event", { runId, event });
  // The watch needs the relay: it is how the app sees a model request in flight (run-watch.cjs).
  const watch = port ? createRunWatch({ stallMs: STALL_MS }) : null;
  // The agent never holds the account key (advisory GHSA-wwm9-6q5v-53g5): Codex, its tools and every command it runs
  // get a random token that only this app's relay accepts, for this run. The relay swaps in the key on the way to the
  // API, so a key read from the agent's environment is useless anywhere else. Without the relay (it failed to
  // start), the run talks to the API directly with the key, as before.
  const token = port ? `ou-local-${crypto.randomBytes(24).toString("hex")}` : null;
  if (port) relayRuns.set(runId, { send, watch, token, key });
  if (!threadId) appEvent("app_agent_run", { model });

  let stallRestarts = 0;
  let watchTimer = null;
  const done = (event) => {
    clearInterval(watchTimer);
    relayRuns.delete(runId);
    send(event);
  };

  // Starts the run's next process after `ms`, once the conversation's earlier process is gone, unless the
  // user pressed Stop in the meantime.
  const relaunch = (runArgs, retried, ms, thread) =>
    setTimeout(async () => {
      if (thread) await endRunsOf(thread);
      if (!stoppedRuns.delete(runId)) launch(runArgs, retried);
      else done({ type: "run.exited", code: 1, stderr: "" });
    }, ms);

  // `retried`: one retry when the conversation is still held (the previous run's process can take a moment to go).
  const launch = (runArgs, retried) => {
    const child = spawn(bin, runArgs, {
      cwd,
      env: {
        ...process.env,
        ...ext.pluginEnv(pluginsFile(), crypt), // the user's plugin secrets (Settings > Plugins)
        OU_API_KEY: token || key,
        OU_API_BASE: port ? `http://127.0.0.1:${port}/${runId}` : API,
        OU_INSTALL_ID: installId(),
        OU_IMAGE_DIR: cwd,
        CODEX_HOME: codexHome(),
        PATH: `${toolsDir}${path.delimiter}${process.env.PATH}`,
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let markExited;
    const run = { child, threadId: threadId || null, exited: new Promise((r) => (markExited = r)), stalled: false };
    runs.set(runId, run);
    readline.createInterface({ input: child.stdout }).on("line", (line) => {
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        return; // not an event line
      }
      watch?.event(event);
      if (event?.type === "thread.started" && event.thread_id) run.threadId = event.thread_id; // a first run learns its id here
      send(event);
    });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr = (stderr + d).slice(-4000)));
    let finished = false;
    const finish = (code) => {
      if (finished) return;
      finished = true;
      if (runs.get(runId) === run) runs.delete(runId);
      markExited();
      const thread = run.threadId;
      const userStopped = stoppedRuns.has(runId);
      if (code && !userStopped && !run.stalled && !retried && thread && /already has an active writer/.test(stderr)) {
        relaunch(runArgs, true, 1500, thread);
        return;
      }
      if (run.stalled && !userStopped && stallRestarts < MAX_STALL_RESTARTS) {
        // Start it again from the saved conversation. A run that never asked the model anything had not
        // started its turn: the user's message goes again. Otherwise the message is in the conversation
        // already, and the agent picks up where it stopped.
        stallRestarts++;
        const fresh = watch.requests === 0;
        watch.reset();
        send({ type: "live.reset" });
        const again = thread ? [...base, "resume", thread, fresh ? prompt : STALL_CONTINUE] : [...base, prompt];
        relaunch(again, false, 500, thread);
        return;
      }
      if (run.stalled && !userStopped) send({ type: "error", message: STALL_MESSAGE });
      stoppedRuns.delete(runId);
      done({ type: "run.exited", code: run.stalled ? 1 : code, stderr: code && !run.stalled ? stderr : "" });
    };
    // The run ends when the process exits, not when its output pipe closes: processes it started can
    // keep the pipe open. The short wait lets the last output lines arrive first.
    child.on("exit", (code) => setTimeout(() => finish(code), 300));
    child.on("close", (code) => finish(code));
    child.on("error", (e) => {
      stderr += String(e.message || e);
      finish(1);
    });
  };

  // A run that waits on nothing and says nothing has stopped (run-watch.cjs): end it, then start it again.
  if (watch) {
    watchTimer = setInterval(() => {
      const run = runs.get(runId);
      if (!run || run.stalled || run.child.exitCode !== null || run.child.signalCode !== null || !watch.stalled()) return;
      run.stalled = true;
      appEvent("app_run_stall", { model, restart: stallRestarts < MAX_STALL_RESTARTS, requests: watch.requests });
      killRun(run);
    }, STALL_CHECK_MS);
  }
  launch(args, false);
  return { ok: true };
}

// ---------------------------------------------------------------------------- network
// All HTTP happens here, in the main process: no CORS limits, and the page never holds the key.

// Dev builds only: OU_DEV_OUTAGE_SECONDS=N makes every request fail for the first N seconds after launch,
// like the ~40 s an API deploy takes, to test that the app recovers on its own.
const DEV_OUTAGE_UNTIL = !app.isPackaged && process.env.OU_DEV_OUTAGE_SECONDS ? Date.now() + 1000 * Number(process.env.OU_DEV_OUTAGE_SECONDS) : 0;

async function request({ url, method = "GET", body, auth = true, claim }) {
  if (![`${API}/`, "https://openuncensored.com/"].some((ok) => url.startsWith(ok))) return { status: 0, json: { error: "blocked" } };
  if (Date.now() < DEV_OUTAGE_UNTIL) return { status: 0, json: { error: { message: "simulated outage" } } };
  const key = readKey();
  const headers = { "Content-Type": "application/json", "X-Title": "OpenUncensored Desktop", "X-OU-Install": installId() };
  if (auth && key) headers.Authorization = `Bearer ${key}`;
  if (claim) headers.Authorization = `Bearer ${claim}`; // agent checkout polling
  try {
    // GETs (balance, models, rankings) give up after 20 s so a stuck connection cannot hold a check forever;
    // POSTs keep no limit (title generation and checkout can be slow).
    const signal = method === "GET" ? AbortSignal.timeout(20000) : undefined;
    const res = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal });
    const json = await res.json().catch(() => ({}));
    return { status: res.status, json };
  } catch (e) {
    return { status: 0, json: { error: { message: String(e.message || e) } } };
  }
}

const streams = new Map(); // streamId -> AbortController

async function chatStream(win, { streamId, model, messages }) {
  const send = (event) => !win.isDestroyed() && win.webContents.send("chat:event", { streamId, ...event });
  const key = readKey();
  if (!key) return send({ type: "error", message: "Add an API key first." });
  const ctrl = new AbortController();
  streams.set(streamId, ctrl);
  try {
    const res = await fetch(`${API}/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "X-Title": "OpenUncensored Desktop", "X-OU-Install": installId() },
      body: JSON.stringify({ model, messages, stream: true }),
      signal: ctrl.signal,
    });
    if (!res.ok || !res.body) {
      const body = await res.json().catch(() => ({}));
      return send({ type: "error", status: res.status, message: body?.error?.message ?? `HTTP ${res.status}` });
    }
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of res.body) {
      buffer += decoder.decode(chunk, { stream: true });
      let cut;
      while ((cut = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, cut);
        buffer = buffer.slice(cut + 2);
        for (const line of block.split("\n")) {
          if (!line.startsWith("data:")) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === "[DONE]") continue;
          let data;
          try {
            data = JSON.parse(payload);
          } catch {
            continue;
          }
          if (data.error) return send({ type: "error", message: data.error.message ?? "Stream error" });
          const delta = data.choices?.[0]?.delta ?? {};
          const reasoning = delta.reasoning_content ?? delta.reasoning;
          if (reasoning) send({ type: "reasoning", text: reasoning });
          if (delta.content) send({ type: "delta", text: delta.content });
        }
      }
    }
    send({ type: "done", model: res.headers.get("x-ou-model") });
  } catch (e) {
    send(ctrl.signal.aborted ? { type: "done", stopped: true } : { type: "error", message: String(e.message || e) });
  } finally {
    streams.delete(streamId);
  }
}

// ---------------------------------------------------------------------------- window

let mainWindow = null;
let quitting = false; // set once the app is really quitting, so the window may close

function createWindow() {
  const { background, symbols } = windowColors();
  const win = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 860,
    minHeight: 560,
    backgroundColor: background,
    // Mac: traffic lights inset into the app's own 52px header. Windows: the native minimize,
    // maximize and close buttons drawn over the right end of that header (the page leaves room).
    ...(IS_WIN
      ? { titleBarStyle: "hidden", titleBarOverlay: { color: background, symbolColor: symbols, height: 52 } }
      : { titleBarStyle: "hiddenInset", trafficLightPosition: { x: 16, y: 18 } }),
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  // Links in model output open in the browser, never inside the app (they render with target="_blank").
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isWebUrl(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  // The window only ever shows the app's own page. Any other navigation (a link without target, a
  // dropped file, a redirect) is stopped; a web address goes to the browser, file: and the rest nowhere.
  const keepAppPage = (e, url, isMainFrame = true) => {
    const target = e.url || url;
    if (appPage.isAppPage(target)) return;
    e.preventDefault();
    if (isMainFrame && isWebUrl(target)) shell.openExternal(target);
  };
  win.webContents.on("will-navigate", (e, url) => keepAppPage(e, url));
  win.webContents.on("will-redirect", (e, url, _inPlace, isMainFrame) => keepAppPage(e, url, e.isMainFrame ?? isMainFrame));
  if (!app.isPackaged && process.env.OU_DEV_DRIVE) {
    win.webContents.once("did-finish-load", () => require("./devdrive.cjs")(win, process.env.OU_DEV_DRIVE));
  }
  if (DEV_URL) win.loadURL(DEV_URL);
  else win.loadFile(INDEX_FILE);
  mainWindow = win;
  win.on("closed", () => {
    if (mainWindow === win) mainWindow = null;
  });
  if (IS_WIN) {
    win.on("close", (e) => {
      if (quitting) return;
      e.preventDefault();
      win.hide();
      trayHint();
    });
    // Signing out or shutting down must not be held up by the window refusing to close.
    win.on("query-session-end", () => {
      quitting = true;
      updater.sessionEnding(); // no update install while Windows shuts down or signs out
    });
    win.on("session-end", () => {
      quitting = true;
      updater.sessionEnding();
    });
  }
  return win;
}

// Bring the window back: from the tray, the Dock, or a second launch.
function showWindow() {
  const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

// Windows: closing the window hides it and the app keeps running in the tray (by the clock), like
// Slack or Claude, so agent tasks keep going. Click the icon to open it; right-click to quit.
let tray = null;
function createTray() {
  tray = new Tray(nativeImage.createFromPath(path.join(__dirname, "tray.png"))); // tray@2x.png on high-DPI screens
  tray.setToolTip(DISPLAY_NAME);
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: `Open ${DISPLAY_NAME}`, click: showWindow },
      { type: "separator" },
      { label: `Quit ${DISPLAY_NAME}`, click: () => app.quit() },
    ]),
  );
  tray.on("click", showWindow);
}
// The first time the window is closed, say where the app went.
function trayHint() {
  const flag = data("tray-hint-shown");
  if (!tray || fs.existsSync(flag)) return;
  try {
    fs.writeFileSync(flag, "");
  } catch {}
  tray.displayBalloon({
    iconType: "info",
    title: `${DISPLAY_NAME} is still running`,
    content: "It is in the tray by the clock. Click the icon to open it, or right-click it to quit.",
  });
}

// The window that sent an IPC message (a closed window is reopened from the Dock as a new one, so
// handlers never hold on to a particular window).
const senderWindow = (e) => BrowserWindow.fromWebContents(e.sender);
const openDialog = (e, properties) => {
  const owner = senderWindow(e);
  return owner ? dialog.showOpenDialog(owner, { properties }) : dialog.showOpenDialog({ properties });
};

// Registered once at startup: Electron refuses a second handler for the same channel. Every handler
// answers only the app's own page: guardIpc (security.cjs) wraps ipcMain before anything is registered.
function registerIpc() {
  ipcMain.handle("key:get", () => readKey());
  ipcMain.handle("key:set", (_e, key) => {
    const current = readKey();
    if (key && current && current !== key) savePreviousKey(current);
    writeKey(key);
    if (key) appEvent("app_key");
  });
  // A promo code (openuncensored.com/api/promo/redeem): a new key with free credit that works only in this
  // install (the request sends X-OU-Install). The key in use before stays saved, to switch back to.
  ipcMain.handle("promo:redeem", async (_e, code) => {
    const r = await request({ url: "https://openuncensored.com/api/promo/redeem", method: "POST", auth: false, body: { code: String(code || "").trim() } });
    const key = r.json && typeof r.json.key === "string" ? r.json.key : null;
    if (r.status !== 200 || !key) {
      const err = r.json && r.json.error;
      return { error: typeof err === "string" ? err : err && err.message ? err.message : r.status ? `HTTP ${r.status}` : "Could not reach OpenUncensored." };
    }
    const current = readKey();
    if (current && current !== key) savePreviousKey(current);
    writeKey(key);
    appEvent("app_key", { promo: true });
    return { key, credits_cents: r.json.credits_cents };
  });
  ipcMain.handle("key:previous", () => {
    const previous = readPreviousKey();
    return previous ? previous.slice(-4) : null;
  });
  ipcMain.handle("key:swap", () => {
    const previous = readPreviousKey();
    if (!previous) return null;
    savePreviousKey(readKey());
    writeKey(previous);
    return previous;
  });
  // Copies the stored key, so a buyer whose key arrived straight into the app can keep a copy.
  ipcMain.handle("key:copy", () => {
    const key = readKey();
    if (key) clipboard.writeText(key);
    return Boolean(key);
  });
  ipcMain.handle("theme:get", () => readTheme());
  // Settings > Skills and Plugins (extensions.cjs). Errors come back as {error} for the form to show.
  const tryIt = (fn) => {
    try {
      return fn();
    } catch (e) {
      return { error: String(e.message || e) };
    }
  };
  ipcMain.handle("skills:list", () => ext.listSkills(skillsDir()));
  ipcMain.handle("skills:import", async (e) => {
    const r = await openDialog(e, ["openDirectory"]);
    if (r.canceled || !r.filePaths[0]) return null;
    return tryIt(() => ({ skill: ext.importSkillFolder(r.filePaths[0], skillsDir()) }));
  });
  ipcMain.handle("skills:create", (_e, form) => tryIt(() => ({ skill: ext.createSkill(skillsDir(), form || {}) })));
  ipcMain.handle("skills:remove", (_e, slug) => ext.removeSkill(skillsDir(), slug));
  ipcMain.handle("skills:show", () => {
    fs.mkdirSync(skillsDir(), { recursive: true });
    return shell.openPath(skillsDir());
  });
  ipcMain.handle("plugins:list", () => ext.listPlugins(pluginsFile()));
  ipcMain.handle("plugins:save", (_e, form) => tryIt(() => ({ plugin: ext.savePlugin(pluginsFile(), form || {}, crypt) })));
  ipcMain.handle("plugins:remove", (_e, name) => ext.removePlugin(pluginsFile(), String(name)));
  ipcMain.handle("plugins:enable", (_e, name, on) => ext.setPluginEnabled(pluginsFile(), String(name), Boolean(on)));
  ipcMain.handle("theme:set", (_e, theme) => writeTheme(theme));
  ipcMain.handle("models:cache:get", () => readModelsCache());
  ipcMain.handle("models:cache:set", (_e, list) => writeModelsCache(list));
  ipcMain.handle("balance:cache:get", () => readBalanceCache());
  ipcMain.handle("balance:cache:set", (_e, b) => writeBalanceCache(b));
  ipcMain.handle("conversations:get", () => readConversations());
  ipcMain.handle("conversations:set", (_e, list) => writeConversations(list));
  ipcMain.handle("folder:pick", async (e) => {
    if (!app.isPackaged && process.env.OU_DEV_FOLDER) return process.env.OU_DEV_FOLDER; // development only
    const r = await openDialog(e, ["openDirectory", "createDirectory"]);
    return r.canceled ? null : r.filePaths[0];
  });
  ipcMain.handle("files:pick", async (e) => {
    const r = await openDialog(e, ["openFile", "multiSelections"]);
    return r.canceled ? [] : r.filePaths;
  });
  // Conversations without a project work in ~/OpenUncensored (~/Open Uncensored before 0.1.8,
  // moved over once; if it cannot be moved the old folder keeps being used).
  ipcMain.handle("folder:default", () => {
    const dir = path.join(app.getPath("home"), "OpenUncensored");
    const old = path.join(app.getPath("home"), "Open Uncensored");
    if (!fs.existsSync(dir) && fs.existsSync(old)) {
      try {
        fs.renameSync(old, dir);
      } catch {
        return old;
      }
    }
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  });
  ipcMain.handle("open:url", (_e, url) => /^https:\/\//.test(url) && shell.openExternal(url));
  // Share: a link to a shared conversation goes to the clipboard; the app itself goes to the macOS share
  // sheet (Messages, Mail, AirDrop...) or, on Windows, to the clipboard. The utm tag counts what it brings.
  ipcMain.handle("text:copy", (_e, text) => {
    if (typeof text !== "string" || text.length > 10000) return false;
    clipboard.writeText(text);
    return true;
  });
  ipcMain.handle("share:log", (_e, what) => {
    if (what === "conversation") appEvent("app_share", { what });
  });
  // how: "sheet" (the macOS share sheet; Windows has none and copies instead) or "copy" (the clipboard).
  ipcMain.handle("share:app", (e, how) => {
    const url = "https://openuncensored.com/?utm_source=desktop-share";
    appEvent("app_share", { what: "app", how: how === "copy" ? "copy" : "sheet" });
    const win = senderWindow(e);
    if (how !== "copy" && process.platform === "darwin" && ShareMenu && win) {
      new ShareMenu({ texts: ["OpenUncensored: uncensored AI models in one app"], urls: [url] }).popup({ browserWindow: win });
      return "menu";
    }
    clipboard.writeText(url);
    return "copied";
  });
  // Pictures the image tool saved, shown inline in the chat and opened in the default image viewer on click.
  // Only image files, so the page cannot read or open anything else through these.
  const isImage = (p) => typeof p === "string" && path.isAbsolute(p) && /\.(png|jpe?g|webp)$/i.test(p);
  ipcMain.handle("image:read", (_e, file) => {
    if (!isImage(file)) return null;
    try {
      if (fs.statSync(file).size > 25 * 1024 * 1024) return null;
      const ext = path.extname(file).slice(1).toLowerCase().replace("jpg", "jpeg");
      return `data:image/${ext};base64,${fs.readFileSync(file).toString("base64")}`;
    } catch {
      return null;
    }
  });
  ipcMain.handle("image:open", (_e, file) => isImage(file) && fs.existsSync(file) && shell.openPath(file));
  // Clips the video tool saved: their bytes for an inline player (the page makes a blob: URL of them, lighter
  // than a base64 data URL for a large file) and the default video player on request. Only video files.
  const isVideo = (p) => typeof p === "string" && path.isAbsolute(p) && /\.(mp4|webm|mov)$/i.test(p);
  ipcMain.handle("video:read", (_e, file) => {
    if (!isVideo(file)) return null;
    try {
      if (fs.statSync(file).size > 100 * 1024 * 1024) return null;
      return fs.readFileSync(file);
    } catch {
      return null;
    }
  });
  ipcMain.handle("video:open", (_e, file) => isVideo(file) && fs.existsSync(file) && shell.openPath(file));
  // An attached file's chip: shows the file in Finder / Explorer (never opens or runs it).
  ipcMain.handle("file:show", (_e, file) => typeof file === "string" && path.isAbsolute(file) && fs.existsSync(file) && shell.showItemInFolder(file));
  // An image pasted into the message box: saved to a temp folder, and its path goes in the message
  // (<image_attached>path</image_attached>) for the agent to open. PNG, JPEG and WebP are kept as
  // they are; anything else the clipboard holds (TIFF, BMP, GIF) is converted to PNG.
  ipcMain.handle("image:paste", (_e, { bytes, type }) => {
    try {
      let buf = Buffer.from(bytes);
      if (!buf.length || buf.length > 20 * 1024 * 1024) return null;
      let ext = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" }[type];
      if (!ext) {
        const img = nativeImage.createFromBuffer(buf);
        if (img.isEmpty()) return null;
        buf = img.toPNG();
        ext = "png";
      }
      const dir = path.join(os.tmpdir(), "OpenUncensored", "pasted");
      fs.mkdirSync(dir, { recursive: true });
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
      const file = path.join(dir, `pasted-${stamp}-${crypto.randomBytes(3).toString("hex")}.${ext}`);
      fs.writeFileSync(file, buf);
      return file;
    } catch {
      return null;
    }
  });
  // A dropped or pasted file with no file behind it (dragged out of a browser, an email or a zip), or one
  // in a system temp folder (the macOS screenshot thumbnail): saved under its own name, made typeable
  // (plain-path.cjs: no U+202F before "PM"), in a temp folder so the agent can open it like any attachment.
  const droppedDir = () => path.join(os.tmpdir(), "OpenUncensored", "dropped", crypto.randomBytes(4).toString("hex"));
  ipcMain.handle("file:save", (_e, { bytes, name }) => {
    try {
      const buf = Buffer.from(bytes);
      if (!buf.length || buf.length > 100 * 1024 * 1024) return null;
      const dir = droppedDir();
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, safeFileName(name));
      fs.writeFileSync(file, buf);
      return file;
    } catch {
      return null;
    }
  });
  // An attached file on disk whose path the model would type back differently (a screenshot dragged from
  // Finder, picked with +, or put back by Rewind): copied (a clone on APFS) to a temp folder under a plain
  // name, and the copy is what the agent gets. Any other path, or one that cannot be copied, comes back as is.
  ipcMain.handle("file:plain", async (_e, file) => {
    if (typeof file !== "string" || !path.isAbsolute(file) || !hasOddChars(file)) return file;
    try {
      const st = await fs.promises.stat(file);
      if (!st.isFile() || st.size > 1024 * 1024 * 1024) return file;
      const dir = droppedDir();
      await fs.promises.mkdir(dir, { recursive: true });
      const copy = path.join(dir, safeFileName(path.basename(file)));
      await fs.promises.copyFile(file, copy, fs.constants.COPYFILE_FICLONE);
      return copy;
    } catch {
      return file;
    }
  });
  ipcMain.handle("net:request", (_e, opts) => request(opts));
  ipcMain.handle("chat:start", (_e, opts) => {
    chatStream(senderWindow(_e), opts);
    return true;
  });
  ipcMain.handle("chat:stop", (_e, streamId) => {
    streams.get(streamId)?.abort();
    return true;
  });
  ipcMain.handle("update:get", () => ({ ...updater.getState(), current: app.getVersion() }));
  ipcMain.handle("update:check", () => updater.checkNow());
  ipcMain.handle("update:install", () => {
    for (const run of runs.values()) killRun(run); // agent tasks stop; they resume from the conversation
    return updater.install();
  });
  updater.onChange((s) => mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents.send("update:state", { ...s, current: app.getVersion() }));
  ipcMain.handle("agent:start", (_e, opts) => startAgent(senderWindow(_e), opts));
  ipcMain.handle("agent:stop", (_e, runId) => {
    if (relayRuns.has(runId) || runs.has(runId)) stoppedRuns.add(runId); // cleared when the run reports its exit
    killRun(runs.get(runId));
    return true;
  });
}

// Electron's default menu takes its labels from app.name, which stays "Open Uncensored" (above).
function setMenu() {
  // Windows: no menu bar (the title bar is the app's own header). Text editing shortcuts work without it.
  if (IS_WIN) return Menu.setApplicationMenu(null);
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: DISPLAY_NAME,
        submenu: [
          { role: "about", label: `About ${DISPLAY_NAME}` },
          { type: "separator" },
          { role: "services" },
          { type: "separator" },
          { role: "hide", label: `Hide ${DISPLAY_NAME}` },
          { role: "hideOthers" },
          { role: "unhide" },
          { type: "separator" },
          { role: "quit", label: `Quit ${DISPLAY_NAME}` },
        ],
      },
      { role: "editMenu" },
      { role: "viewMenu" },
      { role: "windowMenu" },
    ]),
  );
}

app.on("second-instance", () => app.isReady() && showWindow());
app.whenReady().then(() => {
  if (!primary) return; // another copy is running; this one quits
  setMenu();
  nativeTheme.themeSource = readTheme();
  nativeTheme.on("updated", paintWindows); // the choice in Settings, or the OS switching while on System
  guardIpc(ipcMain, appPage.isAppSender);
  registerIpc();
  // No camera, microphone, notifications, clipboard reads, location and so on: the page asks for none of
  // them. Only what it uses (fullscreen video), and only for the app's own page.
  const permitted = (permission, url) => ALLOWED_PERMISSIONS.has(permission) && appPage.isAppPage(url);
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback, details) => callback(permitted(permission, details && details.requestingUrl)));
  session.defaultSession.setPermissionCheckHandler((wc, permission, _origin, details) => permitted(permission, (details && details.requestingUrl) || (wc && wc.getURL())));
  if (IS_WIN) createTray();
  createWindow();
  installId();
  if (freshInstall) appEvent("app_install");
  appEvent("app_launch");
  updater.start({ isBusy: () => runs.size > 0 || streams.size > 0 });
  // After the computer sleeps, the agent's model requests sit on connections that died with the network: end
  // them so the agent retries at once instead of waiting out RELAY_QUIET_MS on "Thinking".
  powerMonitor.on("resume", () => {
    for (const abort of relayInflight) abort();
  });
});
// Agent tasks and chat streams report to the window that started them, so they stop when it closes
// (Mac; the conversation keeps what was done, and sending again carries on) and when the app quits.
// On Windows the window only hides, so they keep running in the tray.
function stopWork() {
  for (const run of runs.values()) killRun(run);
  for (const ctrl of streams.values()) ctrl.abort();
}
// Mac: closing the window leaves the app running in the Dock, like other Mac apps; clicking the
// Dock icon opens a new window. Windows: the window hides to the tray instead of closing (above), so
// this runs only while quitting.
app.on("window-all-closed", () => {
  stopWork();
  if (process.platform !== "darwin") app.quit();
});
app.on("activate", () => {
  if (app.isReady() && BrowserWindow.getAllWindows().length === 0) createWindow();
});
app.on("before-quit", () => {
  quitting = true;
  stopWork();
  flushConversations();
  updater.installOnQuit(); // a downloaded update goes in now, without reopening the app
});
