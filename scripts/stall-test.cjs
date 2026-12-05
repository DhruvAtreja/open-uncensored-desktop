// Checks that an agent run recovers by itself when its requests or its process stop moving (2026-12-05: a
// Windows conversation sat on "Thinking" for over 1.5 hours; the API saw its request dropped within 8 s and
// then nothing). Runs the unpacked app headless on a scratch profile, pointed at a local stand-in for the API
// that forwards to the real one, with short limits, and breaks one run in two ways:
//   blackhole: the first model request is never answered. The relay must give up (RELAY_QUIET_MS) and the
//              agent retry on its own.
//   freeze:    the agent process is frozen (SIGSTOP) when it sends its first model request. The run watch
//              must see a run waiting on nothing, end it and start it again from the conversation.
//   freeze2:   frozen again after that restart: the task must end with the "stopped responding" note
//              instead of spinning.
// The first two pass when the run ends with the answer in the window.
// OU_TEST_STALL_MS overrides the 15 s stall limit (a huge value shows the old behavior: freeze never ends).
//   npx vite build && OU_DEV_KEY=<key> node scripts/stall-test.cjs [blackhole|freeze]
const assert = require("node:assert/strict");
const { spawn, execFileSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const REAL = "https://api.openuncensored.com";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The stand-in API: forwards every request to the real one, except what a scenario takes over.
function standIn(onReply) {
  let replies = 0;
  const held = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    if (req.method === "POST" && /\/responses$/.test(req.url)) {
      replies++;
      if (onReply(replies) === "hold") return held.push(res); // never answered
    }
    const headers = { ...req.headers };
    for (const h of ["host", "content-length", "connection", "accept-encoding"]) delete headers[h];
    try {
      const up = await fetch(REAL + req.url, { method: req.method, headers, body: ["GET", "HEAD"].includes(req.method) ? undefined : body });
      const out = {};
      up.headers.forEach((v, k) => !["content-length", "content-encoding", "transfer-encoding", "connection"].includes(k) && (out[k] = v));
      res.writeHead(up.status, out);
      for await (const c of up.body ?? []) res.write(c);
      res.end();
    } catch {
      res.destroy();
    }
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve({ port: server.address().port, replies: () => replies, close: () => (held.forEach((r) => r.destroy()), server.close()) }),
    ),
  );
}

async function scenario(name) {
  let app;
  const codexPids = () => {
    try {
      return execFileSync("pgrep", ["-P", String(app.pid), "codex"], { encoding: "utf8" }).trim().split("\n").filter(Boolean).map(Number);
    } catch {
      return [];
    }
  };
  let frozen = null;
  const frozenAll = [];
  const api = await standIn((n) => {
    if (name === "blackhole" && n === 1) return "hold";
    if ((name === "freeze" && n === 1) || (name === "freeze2" && n <= 2)) {
      const pid = codexPids()[0] ?? null;
      if (pid) process.kill(pid, "SIGSTOP");
      frozen = pid;
      frozenAll.push(pid);
    }
    return "pass";
  });
  fs.mkdirSync(path.join(ROOT, "node_modules", ".cache"), { recursive: true });
  const work = fs.mkdtempSync(path.join(ROOT, "node_modules", ".cache", "ou-stall-test-"));
  const port = 9300 + Math.floor(Math.random() * 400);
  app = spawn(require("electron"), [ROOT, `--user-data-dir=${path.join(work, "ud")}`, `--remote-debugging-port=${port}`], {
    env: { ...process.env, OU_DEV_API: `http://127.0.0.1:${api.port}/v1`, OU_DEV_RELAY_QUIET_MS: "8000", OU_DEV_STALL_MS: process.env.OU_TEST_STALL_MS || "15000" },
    stdio: "ignore",
  });
  const started = Date.now();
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
    await sleep(1500); // models list
    const question = "Do not use any tools or files. What is the capital of France? Reply with the city name only.";
    await js(`(() => { const t = document.querySelector("textarea"); const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set; set.call(t, ${JSON.stringify(question)}); t.dispatchEvent(new Event("input", { bubbles: true })); t.focus(); })()`);
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    // Done means the run ended (no Stop button) with the answer on screen: the live relay can show the reply
    // while the agent itself is frozen, so the answer alone proves nothing.
    let answered = false;
    let ended = false;
    for (let i = 0; i < 240 && !answered && !(name === "freeze2" && ended); i++) {
      await sleep(500);
      ended = await js(`!document.querySelector('button[title="Stop"]')`);
      answered = ended && (await js(`[...document.querySelectorAll(".md")].some((e) => /paris/i.test(e.textContent))`));
    }
    const secs = Math.round((Date.now() - started) / 1000);
    const errorShown = await js(`document.body.innerText.includes("stopped responding")`);
    console.log(`${name}: answered ${answered} after ${secs} s, model requests ${api.replies()}, frozen pid ${frozen ?? "-"}, stall error shown ${errorShown}`);
    if (name === "freeze2") {
      assert.equal(frozenAll.filter(Boolean).length, 2, "both agent processes were frozen");
      assert.ok(ended, "the task ended instead of spinning");
      assert.ok(errorShown, "the window says the agent stopped responding");
      console.log("PASS (freeze2): a second stall ends the task with a note");
      return;
    }
    if (name === "freeze") assert.ok(frozen, "the agent process was found and frozen");
    assert.ok(answered, "the answer reached the window");
    assert.ok(api.replies() >= 2, "the first request was given up and the run asked again");
    assert.ok(!errorShown, "recovered without ending the task");
    console.log(`PASS (${name}): the run recovered on its own`);
  } finally {
    for (const pid of frozenAll) if (pid) try { process.kill(pid, "SIGKILL"); } catch {}
    app.kill();
    api.close();
    await sleep(500);
    fs.rmSync(work, { recursive: true, force: true });
  }
}

(async () => {
  if (!process.env.OU_DEV_KEY) throw new Error("set OU_DEV_KEY");
  if (!fs.existsSync(path.join(ROOT, "dist", "index.html"))) throw new Error("run `npx vite build` first");
  const only = process.argv[2];
  for (const name of ["blackhole", "freeze", "freeze2"]) if (!only || only === name) await scenario(name);
})().catch((e) => {
  console.error("FAIL:", e.message);
  process.exit(1);
});
