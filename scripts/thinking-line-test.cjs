// Checks that the collapsed "Thought:" line moves while a reply is thinking (2026-12-05): it used to show the FIRST
// line of the reasoning, which never changes during a long think, so a 2-minute Kimi turn looked like a stuck chat.
// Runs the unpacked app headless on a scratch profile, sends one read-only question to the default model (it streams
// its reasoning), and samples the live "Thought:" line.
//   npx vite build && OU_DEV_KEY=<key> node scripts/thinking-line-test.cjs
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  if (!process.env.OU_DEV_KEY) throw new Error("set OU_DEV_KEY");
  if (!fs.existsSync(path.join(ROOT, "dist", "index.html"))) throw new Error("run `npx vite build` first");
  fs.mkdirSync(path.join(ROOT, "node_modules", ".cache"), { recursive: true });
  const work = fs.mkdtempSync(path.join(ROOT, "node_modules", ".cache", "ou-thinking-test-"));
  const port = 9300 + Math.floor(Math.random() * 400);
  const app = spawn(require("electron"), [ROOT, `--user-data-dir=${path.join(work, "ud")}`, `--remote-debugging-port=${port}`], {
    env: { ...process.env },
    stdio: "ignore",
  });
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
    const question = "Do not use any tools or files. Think it through step by step, checking each divisor in turn: is 9973 a prime number? Then answer in one sentence.";
    await js(`(() => { const t = document.querySelector("textarea"); const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set; set.call(t, ${JSON.stringify(question)}); t.dispatchEvent(new Event("input", { bubbles: true })); t.focus(); })()`);
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    const seen = [];
    let sawThought = false;
    for (let i = 0; i < 300; i++) {
      await sleep(300);
      const line = await js(`(() => { const s = [...document.querySelectorAll("span")].find((e) => e.textContent.startsWith("Thought: ") && e.closest("button")); return s ? s.textContent : null; })()`);
      if (line) {
        sawThought = true;
        if (seen[seen.length - 1] !== line) seen.push(line);
      }
      const answered = await js(`[...document.querySelectorAll(".md")].some((e) => /prime/i.test(e.textContent))`);
      if (answered && sawThought) break;
    }
    console.log(`distinct live "Thought:" lines seen: ${seen.length}`);
    for (const s of seen.slice(0, 4)) console.log("  ", s.slice(0, 110));
    if (seen.length > 4) console.log("   ...", seen[seen.length - 1].slice(0, 110));
    assert.ok(sawThought, "the live Thought line appeared");
    assert.ok(seen.length >= 3, `the live Thought line kept changing (saw ${seen.length} distinct values)`);
    console.log("PASS: the live Thought line moves while the model thinks");
  } finally {
    app.kill();
    await sleep(500);
    fs.rmSync(work, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error("FAIL:", e.message);
  process.exit(1);
});
