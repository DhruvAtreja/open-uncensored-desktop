// Attachments the agent can use (2026-12-03 bug: a screenshot dragged from the macOS thumbnail attached,
// then the image tool said "Reference image not found". The file was there: its name has U+202F before
// "PM", and the model typed a plain space). Checks:
//   1. electron/plain-path.cjs (which names are odd, plain names, loose lookup);
//   2. the image and video tools, against a local fake API, given the path as a model types it;
//   3. with --app: the real app (unpacked, scratch profile, fake key) over CDP: drop from Finder, drop of the
//      screenshot thumbnail (a file in TemporaryItems/NSIRD_screencaptureui_...), drop with no file behind it,
//      paste, and Rewind-style re-attach; every attached path must be typeable and readable.
//   node scripts/attach-test.cjs            (plain Node, a few seconds, nothing sent anywhere)
//   npx vite build && node scripts/attach-test.cjs --app      (opens the app window for ~15 s; no API spend)
"use strict";
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");
const { hasOddChars, plainName, safeFileName, findFile } = require("../electron/plain-path.cjs");

const ROOT = path.join(__dirname, "..");
const NNBSP = "\u202f"; // what macOS puts before AM/PM in screenshot names
const SHOT = `Screenshot 2026-12-03 at 5.58.12${NNBSP}PM.png`;
const TYPED = "Screenshot 2026-12-03 at 5.58.12 PM.png"; // as the model writes it back
// A 1x1 PNG; a label after IEND (ignored by decoders) tells the copies apart.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const png = (label) => Buffer.concat([PNG, Buffer.from(`#${label}`)]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
const test = async (name, fn) => {
  try {
    await fn();
    passed++;
    console.log(`ok    ${name}`);
  } catch (e) {
    console.log(`FAIL  ${name}\n      ${e.stack || e}`);
    process.exitCode = 1;
  }
};

// One MCP tool server (image-tool.cjs / video-tool.cjs) on plain Node, as Codex runs it.
function startTool(file, env) {
  const child = spawn(process.execPath, [path.join(ROOT, "electron", file)], { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "inherit"] });
  const waiting = new Map();
  let next = 0;
  readline.createInterface({ input: child.stdout }).on("line", (line) => {
    try {
      const msg = JSON.parse(line);
      waiting.get(msg.id)?.(msg);
      waiting.delete(msg.id);
    } catch {}
  });
  const call = (method, params) =>
    new Promise((resolve) => {
      const id = ++next;
      waiting.set(id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  return { call, stop: () => child.kill() };
}

// A stand-in for the OpenUncensored API: records what the tools send, answers edits with a picture made by
// a fallback model (with a note) and video requests with a failed clip.
function fakeApi() {
  const got = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const json = JSON.parse(body || "{}");
      got.push({ path: req.url, body: json });
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/v1/images/edits") {
        return res.end(JSON.stringify({ data: [{ b64_json: png("edited").toString("base64") }], ou: { cost_usd: 0, model: "fallback-model", note: "Made with fallback-model instead.", images_failed: 1 } }));
      }
      if (req.url === "/v1/videos") return res.end(JSON.stringify({ id: "vid_test", status: "failed", model: "test-video", error: { message: "provider said no" } }));
      res.statusCode = 400;
      res.end(JSON.stringify({ error: { message: "fake API stops here" } }));
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ got, base: `http://127.0.0.1:${server.address().port}/v1`, close: () => server.close() })));
}

async function unitAndTools() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ou-attach-test-"));
  try {
    await test("a macOS screenshot name is odd; plain names are not", () => {
      assert.ok(hasOddChars(`/Users/me/Desktop/${SHOT}`));
      assert.ok(!hasOddChars(`/Users/me/Desktop/${TYPED}`));
      assert.ok(!hasOddChars("C:\\Users\\me\\Pictures\\Screenshot 2026-12-03 175812.png"));
      for (const odd of ["\u00a0", "\u2009", "\u3000", "\t", "\u200b", "\u200e", "\ufeff", "\u00ad"]) assert.ok(hasOddChars(`/tmp/a${odd}b.png`), JSON.stringify(odd));
      assert.ok(hasOddChars("/tmp/Cafe\u0301.png"), "decomposed accents (NFD)");
      assert.ok(!hasOddChars("/tmp/Café 日本 🙂.png"), "plain Unicode is fine");
    });
    await test("plainName and safeFileName make names typeable", () => {
      assert.equal(plainName(SHOT), TYPED);
      assert.equal(plainName("a\u200bb\u00a0c\u2009d.png"), "ab c d.png");
      assert.equal(plainName("Cafe\u0301.png"), "Café.png");
      assert.equal(safeFileName(SHOT), TYPED);
      assert.equal(safeFileName("../x/..\\evil:name?.png"), "evil_name_.png");
      assert.equal(safeFileName(""), "file");
      assert.equal(safeFileName("\u202f"), "file");
    });
    await test("findFile finds the file the model meant", () => {
      const real = path.join(dir, SHOT);
      fs.writeFileSync(real, png("real"));
      assert.equal(findFile(real), real);
      assert.equal(findFile(path.join(dir, TYPED)), real, "plain space");
      assert.equal(findFile(path.join(dir, "Screenshot 2026-12-03 at 5.58.12PM.png")), real, "space dropped");
      assert.equal(findFile(path.join(dir, "Screenshot 2026-12-03 at 5.58.13 PM.png")), null, "another file");
      const sub = path.join(dir, `My${NNBSP}shots`);
      fs.mkdirSync(sub);
      fs.writeFileSync(path.join(sub, "a.png"), png("sub"));
      assert.equal(findFile(path.join(dir, "My shots", "a.png")), path.join(sub, "a.png"), "odd folder name");
      const twin = path.join(dir, "twin\u00a0x.png");
      fs.writeFileSync(twin, png("t1"));
      fs.writeFileSync(path.join(dir, "twin\u2009x.png"), png("t2"));
      assert.equal(findFile(path.join(dir, "twin x.png")), null, "two candidates: none chosen");
      assert.equal(findFile(path.join(dir, "missing", TYPED)), null);
    });
    const api = await fakeApi();
    const env = { OU_API_KEY: "test-key", OU_API_BASE: api.base, OU_IMAGE_DIR: path.join(dir, "out") };
    const image = startTool("image-tool.cjs", env);
    const video = startTool("video-tool.cjs", env);
    try {
      await image.call("initialize", {});
      await video.call("initialize", {});
      await test("image tool: reference typed with a plain space is read (the 2026-12-03 failure)", async () => {
        const r = await image.call("tools/call", { name: "generate_image", arguments: { prompt: "test", reference_images: [path.join(dir, TYPED)] } });
        assert.ok(!r.result.isError, JSON.stringify(r.result));
        // Codex gives the model only structuredContent: the note and the failure count must be in it.
        assert.match(r.result.structuredContent.message, /Made with fallback-model instead\./);
        assert.match(r.result.structuredContent.message, /1 more failed/);
        assert.equal(r.result.structuredContent.model, "fallback-model");
        const sent = api.got.find((g) => g.path === "/v1/images/edits");
        assert.equal(sent.body.images[0], `data:image/png;base64,${png("real").toString("base64")}`);
      });
      await test("image tool: a missing reference still says not found", async () => {
        const r = await image.call("tools/call", { name: "generate_image", arguments: { prompt: "test", reference_images: [path.join(dir, "nope.png")] } });
        assert.ok(r.result.isError && /Reference image not found/.test(r.result.content[0].text));
      });
      await test("video tool: image typed with a plain space is read", async () => {
        const r = await video.call("tools/call", { name: "generate_video", arguments: { prompt: "test", image: path.join(dir, TYPED) } });
        assert.ok(r.result.isError && /provider said no/.test(r.result.content[0].text), JSON.stringify(r.result));
        assert.match(r.result.structuredContent.message, /provider said no/, "the reason reaches the model");
        const sent = api.got.find((g) => g.path === "/v1/videos");
        assert.equal(sent.body.image, `data:image/png;base64,${png("real").toString("base64")}`);
      });
    } finally {
      image.stop();
      video.stop();
      api.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// The real app over CDP. Finder-style files must live outside /var/folders (the app copies anything in a
// system temp folder, see isEphemeralPath), so they go in node_modules/.cache.
async function inApp() {
  if (!fs.existsSync(path.join(ROOT, "dist", "index.html"))) throw new Error("run `npx vite build` first");
  fs.mkdirSync(path.join(ROOT, "node_modules", ".cache"), { recursive: true });
  const work = fs.mkdtempSync(path.join(ROOT, "node_modules", ".cache", "ou-attach-test-"));
  const finder = path.join(work, "Desktop");
  const thumbDir = path.join(work, "TemporaryItems", "NSIRD_screencaptureui_TEST01");
  fs.mkdirSync(finder, { recursive: true });
  fs.mkdirSync(thumbDir, { recursive: true });
  const finderShot = path.join(finder, SHOT);
  const finderPlain = path.join(finder, "plain-photo.png");
  const finderDoc = path.join(finder, `notes${NNBSP}v2.txt`);
  const thumbShot = path.join(thumbDir, SHOT);
  fs.writeFileSync(finderShot, png("finder"));
  fs.writeFileSync(finderPlain, png("plain"));
  fs.writeFileSync(finderDoc, "hello");
  fs.writeFileSync(thumbShot, png("thumb"));
  const port = 9300 + Math.floor(Math.random() * 400);
  const electron = require("electron");
  const app = spawn(electron, [ROOT, `--user-data-dir=${path.join(work, "ud")}`, `--remote-debugging-port=${port}`], {
    env: { ...process.env, OU_DEV_KEY: "ou-attach-test-fake-key" },
    stdio: "ignore",
  });
  // Copies the app makes go to the real temp folder (shared with the installed app): at the end, remove the
  // new ones whose bytes carry this test's marker (a duplicate drop leaves a copy no thumbnail shows).
  const tempRoot = path.join(os.tmpdir(), "OpenUncensored");
  const listTemp = () => ["dropped", "pasted"].flatMap((d) => (fs.existsSync(path.join(tempRoot, d)) ? fs.readdirSync(path.join(tempRoot, d)).map((e) => path.join(tempRoot, d, e)) : []));
  const before = new Set(listTemp());
  const ours = (file) => {
    try {
      const b = fs.readFileSync(file);
      return b.length < 4096 && (b.subarray(0, PNG.length).equals(PNG) || b.toString() === "hello");
    } catch {
      return false;
    }
  };
  try {
    let page;
    for (let i = 0; i < 80 && !page; i++) {
      await sleep(250);
      try {
        page = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === "page");
      } catch {}
    }
    if (!page) throw new Error("the app did not open a page");
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((r) => (ws.onopen = r));
    let n = 0;
    const pending = new Map();
    ws.onmessage = (m) => {
      const d = JSON.parse(m.data);
      if (d.id && pending.has(d.id)) pending.get(d.id)(d), pending.delete(d.id);
    };
    const send = (method, params = {}) => new Promise((r) => { const id = ++n; pending.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
    const js = async (expression) => {
      const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails));
      return r.result?.result?.value;
    };
    for (let i = 0; i < 60 && !(await js(`document.readyState === "complete" && document.querySelector("#root")?.children.length > 0`)); i++) await sleep(250);
    await sleep(800);
    if (!(await js(`Boolean(document.querySelector("textarea"))`))) {
      await js(`[...document.querySelectorAll("button")].find((b) => b.textContent.trim().startsWith("New conversation"))?.click()`);
      await sleep(800);
    }
    assert.ok(await js(`Boolean(document.querySelector("textarea"))`), "composer is open");
    // What the composer holds: image thumbnails carry their path as title, file chips as their text/title.
    const attachedPaths = () =>
      js(`(() => { const box = document.querySelector("textarea").closest(".rounded-\\\\[16px\\\\]"); return [...box.querySelectorAll("[title]")].map((e) => e.title).filter((t) => t.startsWith("/") || /^[A-Z]:\\\\/.test(t)); })()`);
    const clear = async () => {
      await js(`(() => { const box = document.querySelector("textarea").closest(".rounded-\\\\[16px\\\\]"); for (const b of [...box.querySelectorAll('button[title="Remove"]')]) b.click(); })()`);
      await sleep(200);
    };
    const waitFor = async (count) => {
      for (let i = 0; i < 40; i++) {
        const p = await attachedPaths();
        if (p.length >= count) return p;
        await sleep(100);
      }
      return attachedPaths();
    };
    const box = await js(`(() => { const r = document.querySelector("textarea").getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    const dropFiles = async (files) => {
      const data = { items: [], files, dragOperationsMask: 1 };
      for (const type of ["dragEnter", "dragOver", "drop"]) await send("Input.dispatchDragEvent", { type, x: box.x, y: box.y, data });
    };
    // Each attached path: typeable, exists, same bytes as the source.
    const checkAttached = (p, bytes) => {
      assert.ok(!hasOddChars(p), `typeable: ${JSON.stringify(p)}`);
      assert.ok(fs.existsSync(p), `exists: ${p}`);
      assert.deepEqual(fs.readFileSync(p), bytes);
    };

    await test("app: screenshot dropped from Finder is attached as a typeable copy", async () => {
      await dropFiles([finderShot]);
      const [p] = await waitFor(1);
      assert.equal(path.basename(p), TYPED);
      assert.ok(p.includes(`${path.sep}OpenUncensored${path.sep}dropped${path.sep}`), p);
      checkAttached(p, png("finder"));
      assert.ok(fs.existsSync(finderShot), "the original is left alone");
      assert.equal(findFile(p.replace(TYPED, SHOT)), p, "even the odd spelling finds it");
      await clear();
    });
    await test("app: screenshot dropped from the macOS thumbnail (temp file) survives its deletion", async () => {
      await dropFiles([thumbShot]);
      const [p] = await waitFor(1);
      fs.rmSync(thumbShot); // macOS removes the thumbnail's file soon after the drag
      assert.equal(path.basename(p), TYPED);
      checkAttached(p, png("thumb"));
      await clear();
    });
    await test("app: a plain-named Finder file is attached where it is", async () => {
      await dropFiles([finderPlain]);
      const [p] = await waitFor(1);
      assert.equal(p, finderPlain);
      await clear();
    });
    await test("app: an odd-named non-image file gets a typeable copy too", async () => {
      await dropFiles([finderDoc]);
      const [p] = await waitFor(1);
      assert.equal(path.basename(p), "notes v2.txt");
      checkAttached(p, Buffer.from("hello"));
      await clear();
    });
    await test("app: the same file dropped twice is attached once", async () => {
      await dropFiles([finderShot]);
      await waitFor(1);
      await dropFiles([finderShot]);
      await sleep(600);
      const ps = await attachedPaths();
      assert.equal(ps.length, 1, JSON.stringify(ps));
      await clear();
    });
    const fileJs = (label, name) => `new File([Uint8Array.from(atob(${JSON.stringify(png(label).toString("base64"))}), (c) => c.charCodeAt(0))], ${JSON.stringify(name)}, { type: "image/png" })`;
    await test("app: an image dropped with no file behind it is saved under a typeable name", async () => {
      await js(`(() => { const dt = new DataTransfer(); dt.items.add(${fileJs("nopath", SHOT)}); window.dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true })); })()`);
      const [p] = await waitFor(1);
      assert.ok(p.includes(`${path.sep}OpenUncensored${path.sep}`), p);
      checkAttached(p, png("nopath"));
      await clear();
    });
    await test("app: a pasted screenshot is attached", async () => {
      await js(`(() => { const dt = new DataTransfer(); dt.items.add(${fileJs("pasted", "image.png")}); const t = document.querySelector("textarea"); t.focus(); t.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true })); })()`);
      const [p] = await waitFor(1);
      assert.ok(p.includes(`${path.sep}OpenUncensored${path.sep}pasted${path.sep}`), p);
      checkAttached(p, png("pasted"));
      await clear();
    });
    await test("app: window.ou.plainPath (also used for + and Rewind) copies only odd paths", async () => {
      assert.equal(await js(`window.ou.plainPath(${JSON.stringify(finderPlain)})`), finderPlain);
      const missing = path.join(finder, `gone${NNBSP}PM.png`);
      assert.equal(await js(`window.ou.plainPath(${JSON.stringify(missing)})`), missing, "a missing file comes back as is");
      const p = await js(`window.ou.plainPath(${JSON.stringify(finderShot)})`);
      checkAttached(p, png("finder"));
    });
    ws.close();
  } finally {
    app.kill();
    await sleep(500);
    for (const entry of listTemp().filter((e) => !before.has(e))) {
      const files = fs.statSync(entry).isDirectory() ? fs.readdirSync(entry).map((f) => path.join(entry, f)) : [entry];
      if (files.every(ours)) fs.rmSync(entry, { recursive: true, force: true });
    }
    fs.rmSync(work, { recursive: true, force: true });
  }
}

(async () => {
  await unitAndTools();
  if (process.argv.includes("--app")) await inApp().catch((e) => { console.log(`FAIL  app\n      ${e.stack || e}`); process.exitCode = 1; });
  console.log(`\n${passed} passed${process.exitCode ? ", some FAILED" : ""}`);
})();
