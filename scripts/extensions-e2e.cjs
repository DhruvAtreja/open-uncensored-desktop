// End to end for Settings > Skills and Plugins: runs the unpacked app headless on a scratch profile, creates a skill and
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
  if (!fs.existsSync(path.join(ROOT, "dist", "index.html"))) throw new Error("run `npx vite build` first");
  fs.mkdirSync(path.join(ROOT, "node_modules", ".cache"), { recursive: true });
  const work = fs.mkdtempSync(path.join(ROOT, "node_modules", ".cache", "ou-ext-e2e-"));
  const ud = path.join(work, "ud");
  const server = path.join(work, "magic-mcp.cjs");
  fs.writeFileSync(server, SERVER);
  const port = 9300 + Math.floor(Math.random() * 400);
  const app = spawn(require("electron"), [ROOT, `--user-data-dir=${ud}`, `--remote-debugging-port=${port}`], { env: { ...process.env }, stdio: "ignore" });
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
    const click = (text, scope = "document") =>
      js(`(() => { const b = [...${scope}.querySelectorAll("button")].find((e) => e.textContent.trim().startsWith(${JSON.stringify(text)})); if (!b) return false; b.click(); return true; })()`);
    // React keeps its own value: set it through the native setter, then fire input.
    const fill = (selector, index, value) =>
      js(`(() => { const el = document.querySelectorAll(${JSON.stringify(selector)})[${index}]; if (!el) return false; const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(proto, "value").set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);

    for (let i = 0; i < 60 && !(await js(`document.readyState === "complete" && document.querySelector("#root")?.children.length > 0`)); i++) await sleep(250);
    await sleep(1500);

    // Settings: the sidebar button that opens it holds the balance line; find it by the modal it opens.
    const opened = await js(`(() => { const b = [...document.querySelectorAll("button")].find((e) => e.className.includes("m-3 flex items-center gap-3")); if (!b) return false; b.click(); return true; })()`);
    assert.ok(opened, "Settings button found");
    await sleep(600);
    assert.ok(await js(`document.body.innerText.includes("Skills") && document.body.innerText.includes("Plugins")`), "Settings shows Skills and Plugins");

    // A skill made in the form.
    assert.ok(await click("New skill"));
    await sleep(300);
    const modal = `document.querySelector("[class*='max-w-[440px]']")`;
    const fields = await js(`${modal}.querySelectorAll("input, textarea").length`);
    assert.ok(fields >= 3, "skill form fields");
    await js(`(() => { const m = ${modal}; const f = m.querySelectorAll("input, textarea"); const set = (el, v) => { const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(proto, "value").set.call(el, v); el.dispatchEvent(new Event("input", { bubbles: true })); };
      const named = [...f].filter((el) => !el.closest("[role=radiogroup]"));
      const by = (ph) => named.find((el) => (el.placeholder || "").startsWith(ph));
      set(by("Name, e.g."), "secret-word"); set(by("When to use it"), "Use when the user asks for the secret word.");
      set(by("Instructions for the agent"), "The secret word is ORCHID-77. Give it exactly, in capitals."); return true; })()`);
    assert.ok(await click("Save skill", modal));
    await sleep(600);
    assert.ok(await js(`${modal}.innerText.includes("secret-word")`), "the new skill is listed");

    // A plugin: our MCP server, started with node, its answer from MAGIC_SEED set in the form.
    assert.ok(await click("Add plugin", modal));
    await sleep(300);
    await js(`(() => { const m = ${modal}; const set = (el, v) => { const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(proto, "value").set.call(el, v); el.dispatchEvent(new Event("input", { bubbles: true })); };
      const all = [...m.querySelectorAll("input, textarea")];
      const by = (ph) => all.find((el) => (el.placeholder || "").startsWith(ph));
      set(by("name, e.g. files"), "magic");
      set(by("npx -y"), ${JSON.stringify(`"${process.execPath}" "${server}"`)});
      set(by("Environment"), "MAGIC_SEED=4242"); return true; })()`);
    assert.ok(await click("Save plugin", modal));
    await sleep(600);
    assert.ok(await js(`${modal}.innerText.includes("magic")`), "the plugin is listed");
    const stored = fs.readFileSync(path.join(ud, "plugins.json"), "utf8");
    assert.ok(stored.includes('"magic"') && !stored.includes("4242"), "plugin saved, its secret encrypted");
    if (process.env.OU_SHOT) {
      // OU_SHOT=<file.png>: a picture of Settings with the skill and plugin, then stop (no agent call).
      await js(`${modal}.scrollTop = ${modal}.scrollHeight`);
      await sleep(300);
      const shot = await send("Page.captureScreenshot", { format: "png" });
      fs.writeFileSync(process.env.OU_SHOT, Buffer.from(shot.result.data, "base64"));
      console.log("screenshot saved");
      return;
    }
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await sleep(500);

    // Ask a question only the skill and the plugin together can answer.
    if (!(await js(`Boolean(document.querySelector("textarea"))`))) {
      await click("New conversation");
      await sleep(800);
    }
    assert.ok(await js(`Boolean(document.querySelector("textarea"))`), "composer is open");
    const question = "Use the secret-word skill and the magic_number tool. Reply in one line: the secret word, then today's magic number.";
    await js(`(() => { const t = document.querySelector("textarea"); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(t, ${JSON.stringify(question)}); t.dispatchEvent(new Event("input", { bubbles: true })); t.focus(); })()`);
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    let answer = "";
    for (let i = 0; i < 300; i++) {
      await sleep(500);
      const done = await js(`!document.querySelector('button[title="Stop"]')`);
      answer = await js(`[...document.querySelectorAll(".md")].map((e) => e.textContent).join(" | ")`);
      if (done && /ORCHID-77/.test(answer) && /4242/.test(answer)) break;
      if (done && i > 20) break;
    }
    console.log("answer:", answer.slice(-300));
    const config = fs.readFileSync(path.join(ud, "codex", "config.toml"), "utf8");
    const prompt = fs.readFileSync(path.join(ud, "codex", "agent-prompt.md"), "utf8");
    assert.match(config, /\[mcp_servers\.magic\]/);
    assert.ok(!config.includes("4242"), "the secret is not in config.toml");
    assert.match(prompt, /- secret-word: Use when the user asks for the secret word\. \(file: /);
    assert.match(answer, /ORCHID-77/, "the agent used the skill");
    assert.match(answer, /4242/, "the agent used the plugin's tool, which got its environment");
    console.log("PASS: a skill and a plugin added in Settings are used by the agent");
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
