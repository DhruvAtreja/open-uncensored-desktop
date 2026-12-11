// Checks that opening a previous conversation lands at the very bottom (Dhruv, 2026-12-10: "When I open a previous
// session, it auto-scrolls to somewhere above the end, not to the very bottom"). Runs the unpacked app headless on a
// scratch profile seeded with long conversations (code blocks, tables, collapsed reasoning, commands, generated
// pictures and pasted ones, which load after the first render), opens each from the sidebar and measures
// scrollHeight - scrollTop - clientHeight once the view settles. Also checks that a user who scrolls up while
// pictures are still loading is not pulled back down, and that a streaming reply stays in view at the end but leaves a
// reader who scrolled up alone. No real API calls: the key is fake and OU_DEV_API is a local stand-in that streams a
// long made-up reply (free).
//   npx vite build && node scripts/scroll-open-test.cjs        (OU_SHOT=<png> saves a screenshot of the first open)
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const zlib = require("node:zlib");

const ROOT = path.join(__dirname, "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A noisy RGB PNG (noise keeps it large, like a real generated picture, so it takes a while to load).
function png(file, w, h) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  const noise = crypto.randomBytes(raw.length);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0;
    for (let x = 0; x < w * 3; x++) raw[y * (w * 3 + 1) + 1 + x] = (noise[y * (w * 3 + 1) + 1 + x] & 0x3f) + (x % 3 === 0 ? 120 : 60);
  }
  fs.writeFileSync(file, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw, { level: 1 })), chunk("IEND", Buffer.alloc(0))]));
}

const CODE = "```python\nimport json, sys\n\ndef load(path):\n    with open(path) as f:\n        return json.load(f)\n\nfor i, row in enumerate(load(sys.argv[1])):\n    print(i, row['name'], row.get('score', 0))\n```";
const TABLE = "| model | score | price |\n|---|---|---|\n| a | 81.7 | $0.20 |\n| b | 79.0 | $0.35 |\n| c | 74.2 | $0.10 |";

function conversation(id, title, turns, folder, pics, updated) {
  const out = [];
  for (let t = 0; t < turns; t++) {
    const userPic = t % 5 === 2 ? `<image_attached>${pics[(t + 3) % pics.length]}</image_attached>` : "";
    out.push({ role: "user", text: `Question ${t + 1}: make the next picture and explain the code.${userPic}` });
    const items = [
      { kind: "reasoning", id: `r${t}`, text: `Thinking about step ${t + 1}.\nFirst check the folder.\nThen write the code.\n`.repeat(6) },
      { kind: "command", id: `c${t}`, command: `/bin/zsh -lc 'ls -la ${folder}'`, output: "total 8\n-rw-r--r-- 1 me staff 120 a.txt\n".repeat(10), exitCode: 0, running: false },
    ];
    if (t % 2 === 0) items.push({ kind: "image", id: `i${t}`, prompt: `a fox in the snow, take ${t + 1}`, model: "qwen-image-3-uncensored", files: [pics[t % pics.length], pics[(t + 1) % pics.length]], error: "", running: false });
    // The last reply is short, so its steps are in view at the end (step 6 opens one there).
    items.push({
      kind: "message",
      id: `m${t}`,
      text: t === turns - 1 ? "Done: the files are listed above." : `Here is step ${t + 1}.\n\n${CODE}\n\n${TABLE}\n\n- first point about the code\n- second point, longer, so that it wraps onto a second line in the chat column of the window\n\nDone with step ${t + 1}.`,
    });
    out.push({ role: "assistant", text: "", model: "deepseek-v4.1-flash-uncensored", items });
  }
  return { id, kind: "agent", title, model: "deepseek-v4.1-flash-uncensored", folder, turns: out, updated };
}

// A stand-in for the API: the model list, and a reply of 300 lines streamed over about 7.5 s in the Responses API's
// SSE form (what the agent reads; the app's relay turns the deltas into live text). Anything else is a 404.
const MODEL = "deepseek-v4.1-flash-uncensored";
function fakeApi() {
  const server = http.createServer(async (req, res) => {
    for await (const _ of req);
    if (req.method === "GET" && req.url.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ data: [{ id: MODEL, name: "Test model", context_length: 128000, tags: [] }] }));
    }
    if (req.method !== "POST" || !req.url.endsWith("/responses")) {
      res.writeHead(404, { "content-type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "not in the stand-in" } }));
    }
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const ev = (data) => res.write(`event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`);
    const id = `resp_${Date.now()}`;
    ev({ type: "response.created", response: { id } });
    ev({ type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1", role: "assistant", content: [] } });
    let text = "";
    for (let i = 1; i <= 300; i++) {
      const delta = `Line ${i}: streaming text that keeps growing the reply below the fold.\n\n`;
      text += delta;
      ev({ type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta });
      await sleep(25);
    }
    ev({ type: "response.output_item.done", output_index: 0, item: { type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text, annotations: [] }] } });
    ev({ type: "response.completed", response: { id, usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 3000, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 3010 } } });
    res.end();
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ port: server.address().port, close: () => server.close() })));
}

async function main() {
  if (!fs.existsSync(path.join(ROOT, "dist", "index.html"))) throw new Error("run `npx vite build` first");
  fs.mkdirSync(path.join(ROOT, "node_modules", ".cache"), { recursive: true });
  const work = fs.mkdtempSync(path.join(ROOT, "node_modules", ".cache", "ou-scroll-test-"));
  const ud = path.join(work, "ud");
  const folder = path.join(work, "project");
  fs.mkdirSync(ud, { recursive: true });
  fs.mkdirSync(folder, { recursive: true });
  const pics = [];
  for (let i = 0; i < 6; i++) {
    const f = path.join(folder, `pic-${i}.png`);
    png(f, i % 2 ? 1024 : 768, i % 3 ? 1024 : 576);
    pics.push(f);
  }
  const now = Date.now();
  const convos = [
    conversation("long-a", "Long with pictures A", 24, folder, pics, now),
    conversation("long-b", "Long with pictures B", 16, folder, pics, now - 1000),
    conversation("short", "Short one", 1, folder, pics, now - 2000),
  ];
  fs.writeFileSync(path.join(ud, "conversations.json"), JSON.stringify(convos));

  const api = await fakeApi();
  const port = 9300 + Math.floor(Math.random() * 400);
  // A window behind other windows gets no frames (so no ResizeObserver callbacks, which run just before paint) until
  // it is shown again; these switches keep frames coming so a read here matches what a visible window shows.
  const app = spawn(require("electron"), [ROOT, `--user-data-dir=${ud}`, `--remote-debugging-port=${port}`, "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding"], {
    env: { ...process.env, OU_DEV_KEY: "ou-test-fake-key", OU_DEV_API: `http://127.0.0.1:${api.port}/v1` },
    stdio: "ignore",
  });
  let failed = false;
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
    await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 820, deviceScaleFactor: 1, mobile: false });
    for (let i = 0; i < 60 && !(await js(`document.readyState === "complete" && [...document.querySelectorAll("aside p")].some((s) => s.textContent === "Short one")`)); i++) await sleep(250);
    await sleep(500);

    const open = (title) => js(`(() => { const s = [...document.querySelectorAll("aside p")].find((e) => e.textContent === ${JSON.stringify(title)}); s.closest("[class*=cursor-default]").click(); return true; })()`);
    // The chat's scroll box: the main column's overflow-y-auto element.
    const SCROLLER = `document.querySelector("main .overflow-y-auto")`;
    // Measured after a frame, so the app's ResizeObserver (it runs just before paint) has caught up with the last change.
    const measure = () => js(`new Promise((r) => { let done = false; requestAnimationFrame(() => setTimeout(() => ((done = true), r()), 0)); setTimeout(() => done || r(), 1000); }).then(() => { const el = ${SCROLLER}; return { top: Math.round(el.scrollTop), client: el.clientHeight, height: el.scrollHeight, gap: Math.round(el.scrollHeight - el.scrollTop - el.clientHeight), imgs: document.querySelectorAll("main img").length - document.querySelectorAll("main img[src^='/'], main img[src*='logo']").length }; })`);
    const wheel = async (deltaY, times) => {
      const b = await js(`(() => { const r = ${SCROLLER}.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
      for (let i = 0; i < times; i++) {
        await send("Input.dispatchMouseEvent", { type: "mouseWheel", x: b.x, y: b.y, deltaX: 0, deltaY });
        await sleep(30);
      }
    };

    // Pictures read from disk arrive within ~100 ms here; on a busy machine or with many large pictures they come
    // later. slow(ms) makes each new picture show up ms (plus 60 ms per picture) after it is put on the page: a
    // MutationObserver (it runs before the next layout) takes the data off the <img> and puts it back later.
    await js(`(() => { window.__delay = 0; window.__n = 0; new MutationObserver((muts) => { if (!window.__delay) return; for (const m of muts) for (const node of m.addedNodes) { if (node.nodeType !== 1) continue; for (const img of node.tagName === "IMG" ? [node] : node.querySelectorAll("img")) { const src = img.getAttribute("src"); if (src && src.startsWith("data:")) { img.removeAttribute("src"); setTimeout(() => img.setAttribute("src", src), window.__delay + 60 * window.__n++); } } } }).observe(document.body, { childList: true, subtree: true }); })()`);
    const slow = (ms) => js(`window.__delay = ${ms}; window.__n = 0`);

    let shot = null;
    // 1) Open each long conversation (from another one, as a user does) and watch where it lands. The last two
    // opens get pictures that arrive late (from 0.8 s to 2.5 s after the open, growing the page as they come).
    for (const [from, to, late] of [["Short one", "Long with pictures A"], ["Long with pictures A", "Long with pictures B"], ["Short one", "Long with pictures B", true], ["Long with pictures B", "Long with pictures A", true]]) {
      await open(from);
      await sleep(600);
      await slow(late ? 800 : 0);
      await open(to);
      const samples = [];
      const t0 = Date.now();
      for (let i = 0; i < 30; i++) {
        await sleep(100);
        samples.push({ ms: Date.now() - t0, ...(await measure()) });
      }
      await sleep(1500);
      const end = await measure();
      const timeline = samples.filter((_, i) => i % 3 === 0).map((s) => `${s.ms}ms gap=${s.gap} h=${s.height}`).join(", ");
      console.log(`${from} -> ${to}${late ? " (late pictures)" : ""}: settled gap=${end.gap}px (scrollTop ${end.top} + clientHeight ${end.client} vs scrollHeight ${end.height})`);
      console.log(`   ${timeline}`);
      if (end.gap > 1) {
        failed = true;
        console.log(`   FAIL: not at the bottom (${end.gap}px above the end)`);
      }
      if (process.env.OU_SHOT && !shot) {
        // The first open, as the user sees it.
        shot = await send("Page.captureScreenshot", { format: "png" });
        fs.writeFileSync(process.env.OU_SHOT, Buffer.from(shot.result.data, "base64"));
        console.log(`   screenshot: ${process.env.OU_SHOT}`);
      }
    }

    // 2) A user who scrolls up while the pictures are still loading is not pulled back down. Pictures that load above
    // the view move scrollTop (the browser's scroll anchoring keeps the text in view still), so the check is the
    // distance to the end: loading can only add to it, and it shrinks only if something scrolls the view down.
    await open("Short one");
    await sleep(600);
    await slow(1500);
    await open("Long with pictures A");
    await sleep(120);
    const atOpen = await measure();
    const box = await js(`(() => { const r = ${SCROLLER}.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    for (let i = 0; i < 6; i++) {
      await send("Input.dispatchMouseEvent", { type: "mouseWheel", x: box.x, y: box.y, deltaX: 0, deltaY: -400 });
      await sleep(30);
    }
    await sleep(300);
    const afterWheel = await measure();
    await sleep(2500);
    const later = await measure();
    await slow(0);
    console.log(`scrolled up while loading (page ${atOpen.height}px at the open, ${afterWheel.height}px after the scroll up, ${later.height}px 2.5 s later): ${afterWheel.gap}px above the end right after, ${later.gap}px 2.5 s later (scrollTop ${afterWheel.top} -> ${later.top})`);
    // (The test's delay swaps 200 px spinner boxes for empty <img>s, which can take a little off below the view.)
    if (!(afterWheel.gap > 600 && later.gap >= afterWheel.gap - 250 && later.height > atOpen.height)) {
      failed = true;
      console.log("   FAIL: the view was pulled back toward the end after the user scrolled up");
    }

    // 3) Scrolling back down to the end by hand holds the end again: content that grows after that stays in view.
    await wheel(400, 10);
    await sleep(300);
    const back = await measure();
    await js(`(() => { const el = ${SCROLLER}; const d = document.createElement("div"); d.style.height = "300px"; d.id = "late-grow"; el.firstElementChild.appendChild(d); })()`);
    await sleep(600);
    const grown = await measure();
    await js(`document.getElementById("late-grow")?.remove()`);
    console.log(`scrolled back down to the end (gap ${back.gap}px), then the content grew by 300px: gap ${grown.gap}px`);
    if (grown.gap > 1) {
      failed = true;
      console.log("   FAIL: growth below a reader at the bottom was not followed");
    }

    // 4) Rewind on the last message, scroll up, then Undo: the turns come back and the view goes to the end again.
    await js(`[...document.querySelectorAll("main button")].filter((b) => b.textContent.trim() === "Rewind").pop().click()`);
    await sleep(400);
    await wheel(-400, 5);
    await sleep(300);
    await js(`[...document.querySelectorAll("main button")].find((b) => b.textContent.trim() === "Undo").click()`);
    await sleep(1500);
    const undone = await measure();
    console.log(`after Rewind, scroll up and Undo: gap ${undone.gap}px`);
    if (undone.gap > 1) {
      failed = true;
      console.log("   FAIL: Undo did not go back to the end");
    }

    // 5) A reply streaming at the end stays in view; a reader who scrolls up mid-reply is left where they are, also
    // when the finished reply replaces the live text.
    await open("Short one");
    await sleep(600);
    await open("Long with pictures A");
    await sleep(500);
    await js(`(() => { const t = document.querySelector("textarea"); const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set; set.call(t, "Write 300 lines."); t.dispatchEvent(new Event("input", { bubbles: true })); t.focus(); })()`);
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    const liveLines = () => js(`(() => { const m = [...document.querySelectorAll(".md")].pop()?.textContent.match(/Line (\\d+):/g); return m ? m.length : 0; })()`);
    for (let i = 0; i < 80 && (await liveLines()) < 20; i++) await sleep(250);
    // What is painted: a CDP read can land between a React commit and the next frame, when the app has not caught
    // up yet. A ResizeObserver made now runs after the app's in each frame, just before paint.
    await js(`(() => { const el = ${SCROLLER}; window.__gaps = []; window.__ro = new ResizeObserver(() => window.__gaps.push(Math.round(el.scrollHeight - el.scrollTop - el.clientHeight))); window.__ro.observe(el.firstElementChild); })()`);
    const before = { lines: await liveLines(), ...(await measure()) };
    await sleep(1800);
    const after = { lines: await liveLines(), ...(await measure()) };
    const painted = await js(`(() => { window.__ro.disconnect(); return window.__gaps.splice(0); })()`);
    const worst = Math.max(...painted);
    console.log(`streaming at the end: lines ${before.lines} -> ${after.lines}, page ${before.height} -> ${after.height}px, ${painted.length} frames that grew, largest painted gap ${worst}px`);
    if (after.lines <= before.lines || painted.length < 5 || worst > 1) {
      failed = true;
      console.log("   FAIL: the streaming reply did not stay in view (or did not stream)");
    }
    const box2 = await js(`(() => { const r = ${SCROLLER}.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    for (let i = 0; i < 3; i++) {
      await send("Input.dispatchMouseEvent", { type: "mouseWheel", x: box2.x, y: box2.y, deltaX: 0, deltaY: -400 });
      await sleep(30);
    }
    await sleep(200);
    const upMid = await measure();
    // The line in the middle of the view, and where it is on screen (the finished reply replaces the live text, so it
    // is found again by its words).
    const lineAt = (label) =>
      js(`(() => {
        const r = ${SCROLLER}.getBoundingClientRect();
        const ps = [...document.querySelectorAll(".md p")].filter((p) => /^Line \\d+:/.test(p.textContent));
        const label = ${JSON.stringify(label ?? null)};
        const mid = r.top + r.height / 2;
        const p = label ? ps.find((p) => p.textContent.startsWith(label + ":")) : ps.find((p) => { const b = p.getBoundingClientRect(); return b.bottom >= mid - 20 && b.top <= mid + 20; });
        return p ? { label: p.textContent.split(":")[0], y: Math.round(p.getBoundingClientRect().top) } : null;
      })()`);
    const seen = await lineAt();
    for (let i = 0; i < 120 && (await js(`Boolean(document.querySelector('button[title="Stop"]'))`)); i++) await sleep(250);
    await sleep(800);
    const finished = await measure();
    const finalLines = await liveLines();
    const seenAfter = seen && (await lineAt(seen.label));
    console.log(`scrolled up mid-reply: ${upMid.gap}px above the end, ${finished.gap}px after the reply finished (${finalLines} lines); "${seen?.label}" at y=${seen?.y} then y=${seenAfter?.y}`);
    if (!(upMid.gap > 600 && finished.gap > upMid.gap && finalLines === 300 && seen && seenAfter && Math.abs(seenAfter.y - seen.y) <= 2)) {
      failed = true;
      console.log("   FAIL: the reader was moved while the reply streamed or finished");
    }

    // 6) At the end, opening a step (a command's output) in view keeps it where it was clicked instead of pulling the
    // view to the end over it.
    await open("Short one");
    await sleep(600);
    await open("Long with pictures B"); // A now ends with step 5's long reply
    await sleep(800);
    const target = await js(`(() => { const r = ${SCROLLER}.getBoundingClientRect(); const b = [...document.querySelectorAll("main .font-mono")].map((s) => s.closest("button")).filter(Boolean).filter((b) => { const q = b.getBoundingClientRect(); return q.top > r.top + 10 && q.bottom < r.bottom - 10; }).pop(); if (!b) return null; b.id = "open-me"; const q = b.getBoundingClientRect(); return { x: q.x + 40, y: q.y + q.height / 2, top: Math.round(q.top) }; })()`);
    if (!target) {
      failed = true;
      console.log("   FAIL: no command row in view at the end");
    } else {
      const atEnd = await measure();
      await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: target.x, y: target.y });
      await send("Input.dispatchMouseEvent", { type: "mousePressed", x: target.x, y: target.y, button: "left", clickCount: 1 });
      await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: target.x, y: target.y, button: "left", clickCount: 1 });
      await sleep(400);
      const opened = await measure();
      const now = await js(`(() => { const b = document.getElementById("open-me"); return { top: Math.round(b.getBoundingClientRect().top), output: Boolean(b.parentElement.querySelector("pre")) }; })()`);
      console.log(`opened a command at the end (gap ${atEnd.gap}px): its row at y=${target.top} then y=${now.top}, output shown ${now.output}, gap now ${opened.gap}px`);
      if (!(atEnd.gap <= 1 && now.output && Math.abs(now.top - target.top) <= 2)) {
        failed = true;
        console.log("   FAIL: the opened step did not stay where it was clicked");
      }
    }

    assert.ok(!failed, "see FAIL lines above");
    console.log("PASS: previous conversations open at the very bottom, and a user's scroll up is respected");
  } finally {
    app.kill();
    api.close();
    await sleep(500);
    fs.rmSync(work, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error(e.message ?? e);
  process.exit(1);
});
