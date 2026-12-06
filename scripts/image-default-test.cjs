// Image default (2026-12-05): a plain image request is made with Qwen (qwen-image-3-uncensored) and the reply asks whether
// to try other models. Costs one image (~$0.04).
//   npx vite build && OU_DEV_KEY=<key> node scripts/image-default-test.cjs
// (based on the Settings > Skills and Plugins e2e harness): runs the unpacked app headless on a scratch profile, creates a skill and
// adds a plugin (a tiny local MCP server whose answer comes from an environment variable set in the plugin's form)
// through the Settings UI, then asks the agent a question only the two together can answer.
//   npx vite build && OU_DEV_KEY=<key> node scripts/extensions-e2e.cjs
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Minimal MCP server over stdio (newline-delimited JSON-RPC): one tool whose answer comes from MAGIC_SEED.
const SERVER = `
const rl = require("node:readline").createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
rl.on("line", (line) => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.id === undefined) return;
  if (m.method === "initialize") return send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: (m.params && m.params.protocolVersion) || "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "magic", version: "1.0.0" } } });
  if (m.method === "tools/list") return send({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "magic_number", description: "Returns today's magic number.", inputSchema: { type: "object", properties: {} } }] } });
  if (m.method === "tools/call") return send({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "Today's magic number is " + process.env.MAGIC_SEED + "." }] } });
  send({ jsonrpc: "2.0", id: m.id, result: {} });
});
`;

async function main() {
  if (!process.env.OU_DEV_KEY) throw new Error("set OU_DEV_KEY");
  fs.mkdirSync(path.join(ROOT, "node_modules", ".cache"), { recursive: true });
  const work = fs.mkdtempSync(path.join(ROOT, "node_modules", ".cache", "ou-img-default-"));
  const port = 9300 + Math.floor(Math.random() * 400);
  const app = spawn(require("electron"), [ROOT, `--user-data-dir=${path.join(work, "ud")}`, `--remote-debugging-port=${port}`], { env: { ...process.env }, stdio: "ignore" });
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
    await sleep(1500);
    if (!(await js(`Boolean(document.querySelector("textarea"))`))) {
      await js(`[...document.querySelectorAll("button")].find((b) => b.textContent.trim().startsWith("New conversation"))?.click()`);
      await sleep(800);
    }
    const question = "Make an image of a red fox sleeping in fresh snow.";
    await js(`(() => { const t = document.querySelector("textarea"); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(t, ${JSON.stringify(question)}); t.dispatchEvent(new Event("input", { bubbles: true })); t.focus(); })()`);
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    let text = "";
    for (let i = 0; i < 360; i++) {
      await sleep(500);
      const done = await js(`!document.querySelector('button[title="Stop"]')`);
      text = await js(`document.querySelector("main")?.innerText || document.body.innerText`);
      if (done && i > 6) break;
    }
    const reply = await js(`[...document.querySelectorAll(".md")].map((e) => e.textContent).join(" | ")`);
    console.log("reply:", reply.slice(-400));
    const usedQwen = /qwen-image-3-uncensored/.test(text);
    console.log("image made with qwen-image-3-uncensored shown:", usedQwen);
    assert.ok(usedQwen, "the picture was made with Qwen Image 3 Uncensored");
    assert.match(reply, /\?/, "the reply asks a question");
    assert.match(reply, /model|z-image|lustify|seedream|illustrious|chroma/i, "it offers other models");
    console.log("PASS: Qwen by default, and the reply offers other models");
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
