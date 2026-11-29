// Checks electron/security.cjs: which URLs count as the app's own page, the IPC sender check and the
// ipcMain guard. Plain Node, no Electron.   node scripts/security-test.cjs
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { isWebUrl, appPagePolicy, guardIpc } = require("../electron/security.cjs");

let passed = 0;
const test = (name, fn) => {
  try {
    fn();
    passed++;
    console.log(`ok    ${name}`);
  } catch (e) {
    console.log(`FAIL  ${name}\n      ${e.stack || e}`);
    process.exitCode = 1;
  }
};

const MAC_INDEX = "/Applications/OpenUncensored.app/Contents/Resources/app.asar/dist/index.html";
const MAC_URL = "file:///Applications/OpenUncensored.app/Contents/Resources/app.asar/dist/index.html";
const packaged = appPagePolicy({ indexFile: MAC_INDEX, devUrl: null, platform: "darwin" });

test("packaged: the app's index.html file URL is the app page", () => assert.ok(packaged.isAppPage(MAC_URL)));
test("packaged: a fragment on it is still the app page", () => assert.ok(packaged.isAppPage(MAC_URL + "#x")));
for (const bad of [
  "http://localhost/",
  "http://localhost:5173/",
  "http://localhost.attacker.com/",
  "http://localhost@attacker.com/",
  "https://openuncensored.com/",
  "file:///Applications/OpenUncensored.app/Contents/Resources/app.asar/dist/other.html",
  "file:///tmp/index.html",
  "file:///Users/me/Downloads/dist/index.html",
  MAC_URL + "?q=1",
  "file://evilhost/Applications/OpenUncensored.app/Contents/Resources/app.asar/dist/index.html",
  "file:///Applications/OpenUncensored.app/Contents/Resources/app.asar/dist%2Findex.html",
  "data:text/html,hi",
  "javascript:alert(1)",
  "about:blank",
  "devtools://devtools/bundled/inspector.html",
  "",
  "not a url",
]) {
  test(`packaged: not the app page: ${bad || "(empty)"}`, () => assert.equal(packaged.isAppPage(bad), false));
}
test("packaged: ../ tricks resolve to the real path first", () => {
  assert.ok(packaged.isAppPage("file:///Applications/OpenUncensored.app/Contents/Resources/app.asar/electron/../dist/index.html"));
  assert.equal(packaged.isAppPage("file:///Applications/OpenUncensored.app/Contents/Resources/app.asar/dist/../../evil/index.html"), false);
});

const dev = appPagePolicy({ indexFile: MAC_INDEX, devUrl: "http://localhost:5173/", platform: "darwin" });
test("dev: the exact OU_DEV_URL origin is the app page", () => assert.ok(dev.isAppPage("http://localhost:5173/src/main.tsx")));
test("dev: other ports, hosts and look-alikes are not", () => {
  for (const u of ["http://localhost:5174/", "http://localhost.attacker.com:5173/", "http://localhost@attacker.com:5173/", "https://localhost:5173/", "http://127.0.0.1:5173/"]) {
    assert.equal(dev.isAppPage(u), false, u);
  }
});
test("dev: a non-http OU_DEV_URL allows nothing extra", () => assert.equal(appPagePolicy({ indexFile: MAC_INDEX, devUrl: "file:///tmp/x.html" }).isAppPage("file:///tmp/x.html"), false));

const WIN_INDEX = "C:\\Users\\Jürgen Müller\\AppData\\Local\\Programs\\OpenUncensored\\resources\\app.asar\\dist\\index.html";
const win = appPagePolicy({ indexFile: WIN_INDEX, platform: "win32" });
test("windows: the URL Chromium reports for loadFile (encoded, forward slashes)", () =>
  assert.ok(win.isAppPage("file:///C:/Users/J%C3%BCrgen%20M%C3%BCller/AppData/Local/Programs/OpenUncensored/resources/app.asar/dist/index.html")));
test("windows: drive letter and path case do not matter", () =>
  assert.ok(win.isAppPage("file:///c:/users/J%C3%BCrgen%20M%C3%BCller/AppData/Local/Programs/OpenUncensored/resources/app.asar/dist/index.html")));
test("windows: a UNC path (file://host/share) is never the app page", () =>
  assert.equal(win.isAppPage("file://evil/C$/Users/J%C3%BCrgen%20M%C3%BCller/AppData/Local/Programs/OpenUncensored/resources/app.asar/dist/index.html"), false));
test("windows: another drive is not the app page", () =>
  assert.equal(win.isAppPage("file:///D:/Users/J%C3%BCrgen%20M%C3%BCller/AppData/Local/Programs/OpenUncensored/resources/app.asar/dist/index.html"), false));

test("isWebUrl: only http and https", () => {
  for (const u of ["http://a.com", "https://a.com/x?y", "HTTPS://A.COM"]) assert.ok(isWebUrl(u), u);
  for (const u of ["file:///etc/hosts", "javascript:alert(1)", "data:text/html,x", "mailto:a@b.c", "smb://h/s", "ms-settings:", "/relative", "", null]) assert.equal(isWebUrl(u), false, String(u));
});

const frame = (url, parent = null) => ({ url, parent });
test("sender: the main frame of the app page is accepted", () => assert.ok(packaged.isAppSender({ senderFrame: frame(MAC_URL) })));
test("sender: a subframe showing the app page is refused", () => assert.equal(packaged.isAppSender({ senderFrame: frame(MAC_URL, frame(MAC_URL)) }), false));
test("sender: another page is refused", () => assert.equal(packaged.isAppSender({ senderFrame: frame("http://localhost.attacker.com/") }), false));
test("sender: no frame (destroyed or navigated away) is refused", () => assert.equal(packaged.isAppSender({ senderFrame: null }), false));
test("sender: a frame that throws is refused", () =>
  assert.equal(
    packaged.isAppSender({
      get senderFrame() {
        throw new Error("Render frame was disposed");
      },
    }),
    false,
  ));

// guardIpc on a stand-in ipcMain: an EventEmitter plus handle/handleOnce like Electron's.
function fakeIpc() {
  const ipc = new EventEmitter();
  ipc.handlers = new Map();
  ipc.handle = (ch, fn) => ipc.handlers.set(ch, fn);
  ipc.handleOnce = (ch, fn) => ipc.handlers.set(ch, fn);
  ipc.invoke = (ch, event, ...args) => ipc.handlers.get(ch)(event, ...args);
  return ipc;
}
const good = { senderFrame: frame(MAC_URL) };
const evil = { senderFrame: frame("http://localhost.attacker.com/") };
test("guard: handle answers the app page and throws for anyone else", () => {
  const ipc = fakeIpc();
  const refusals = [];
  guardIpc(ipc, packaged.isAppSender, (m) => refusals.push(m));
  ipc.handle("key:get", () => "KEY");
  assert.equal(ipc.invoke("key:get", good), "KEY");
  assert.throws(() => ipc.invoke("key:get", evil), /Refused/);
  assert.equal(refusals.length, 1);
  assert.match(refusals[0], /key:get.*localhost\.attacker\.com/);
});
test("guard: handleOnce is guarded too", () => {
  const ipc = fakeIpc();
  guardIpc(ipc, packaged.isAppSender, () => {});
  ipc.handleOnce("x", () => 1);
  assert.throws(() => ipc.invoke("x", evil), /Refused/);
});
test("guard: on/once listeners run only for the app page, and removeListener still works", () => {
  const ipc = fakeIpc();
  guardIpc(ipc, packaged.isAppSender, () => {});
  const seen = [];
  const fn = (e, v) => seen.push(v);
  ipc.on("msg", fn);
  ipc.emit("msg", evil, "from evil");
  ipc.emit("msg", good, "from app");
  ipc.removeListener("msg", fn);
  ipc.emit("msg", good, "after remove");
  let once = 0;
  ipc.once("one", () => once++);
  ipc.emit("one", evil);
  ipc.emit("one", good);
  ipc.emit("one", good);
  assert.deepEqual(seen, ["from app"]);
  assert.equal(once, 1);
  assert.equal(ipc.listenerCount("one"), 0);
});

console.log(`\n${passed} passed${process.exitCode ? ", some FAILED" : ""}`);
