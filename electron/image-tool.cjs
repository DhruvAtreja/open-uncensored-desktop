// Image generation tool for the agent: a minimal MCP server (stdio, newline-delimited JSON-RPC)
// that the bundled Codex starts for every agent run (see codexHome() in main.cjs). It calls the
// OpenUncensored images API with the user's key and saves the pictures into the conversation's
// folder, returning their paths so the agent can use them and the app can show them.
//
// Run by the app's own Electron binary with ELECTRON_RUN_AS_NODE=1, so it needs no Node install.
// Environment: OU_API_KEY (the user's key), OU_IMAGE_DIR (the conversation's folder),
// OU_API_BASE (defaults to the public API).
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const { findFile } = require("./plain-path.cjs");

const API = process.env.OU_API_BASE || "https://api.openuncensored.com/v1";
// Qwen by default for new pictures and edits (Dhruv, 2026-12-05: "if the user asks to generate an image, then they should use
// the Qwen by default, but they should also ask the user if they want to try other models"). Until then z-image-turbo.
const DEFAULT_MODEL = "qwen-image-3-uncensored";
const DEFAULT_EDIT_MODEL = "qwen-image-3-edit"; // when reference images are given (best in Dhruv's tests, 2026-11-12)
const MAX_REF_BYTES = 20 * 1024 * 1024;
const SIZES = ["1024x1024", "1024x1536", "1536x1024", "1024x1792", "1792x1024", "512x512"];
// Guardrails against silent agent burn loops (2026-11-28: a user asked for 1 image and the agent
// retried / self-re-edited 15-20 times in one go, spending several dollars without showing the first output).
const MAX_CONSECUTIVE_ERRORS = 2;
const SELF_REEDIT_WINDOW_MS = 180_000;
const MAX_SELF_REEDITS_IN_WINDOW = 1;
let consecutiveErrors = 0;
const generatedFiles = new Map(); // resolved path -> created timestamp ms
let recentSelfReedits = []; // timestamps ms of self-re-edits of images this session just created

const TOOLS = [
  {
    name: "generate_image",
    description:
      "Generate images from a text prompt with an uncensored image model (adult content allowed; nothing involving minors or real people without consent). " +
      "Saves the images as files in the working folder (or `directory`) and returns their paths. Each image is billed to the user's OpenUncensored credits, about $0.01 to $0.04. " +
      "Call list_image_models to see every model. Use qwen-image-3-uncensored for new pictures unless the user names another model (the default: high detail at 1K or 2K). " +
      "After returning the pictures, ask the user in one short line whether they want to try other models, naming two or three that suit the request. " +
      "Other good picks: z-image-turbo (fast photoreal, cheapest), lustify-v8 (explicit photo), " +
      "wai-illustrious (anime; start the prompt with 'masterpiece, best quality'), pony-diffusion-v6 (stylised; start with 'score_9, score_8_up, score_7_up'), chroma (strong prompt following). " +
      "To keep a character, person or object from existing pictures (same face and outfit in a new scene, a new pose, a restyle), pass their file paths as reference_images: " +
      "the default model is then qwen-image-3-edit (the best edits, high detail, up to 3 references). Use qwen-image-3-edit for every edit, adult and explicit ones included, unless the user names another model: " +
      "it is not the cautious choice to swap it for another model up front. Only if a qwen-image-3-edit call returns an error or a refusal, retry once with qwen-edit-uncensored. " +
      "If the user named a specific model (e.g. seedream-v5-5-edit), do not switch models silently. Never inspect and repeatedly re-edit your own generated image in a loop: return the saved image to the user first and wait for their feedback before spending more credits. " +
      "seedream-v5-5-edit is for keeping one character consistent across many images (up to 10 references). " +
      "In the prompt, say what must stay the same and what changes.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "What to draw. Be specific about subject, style, lighting and composition." },
        model: { type: "string", description: `Image model id. Default ${DEFAULT_MODEL}, or ${DEFAULT_EDIT_MODEL} when reference_images are given (leave it out for edits).` },
        size: { type: "string", enum: SIZES, description: "Image size. Default 1024x1024." },
        n: { type: "integer", minimum: 1, maximum: 4, description: "Number of images, 1 to 4. Default 1." },
        negative_prompt: { type: "string", description: "What to keep out of the image (used by the Civitai models)." },
        reference_images: {
          type: "array",
          items: { type: "string" },
          description: "Paths of existing pictures (PNG, JPEG, WebP) to keep the character or subject from. Relative paths are in the working folder.",
        },
        strength: {
          type: "number",
          minimum: 0,
          maximum: 1,
          description: "Only for image to image on the Civitai SDXL models with one reference: 0 keeps the picture, 1 redraws freely. Default 0.6.",
        },
        filename: { type: "string", description: "Base file name without extension. Default: derived from the prompt." },
        directory: { type: "string", description: "Absolute folder to save into. Default: the conversation's working folder." },
      },
      required: ["prompt"],
    },
  },
  {
    name: "list_image_models",
    description: "List the available image models with their price per image and a one line description.",
    inputSchema: { type: "object", properties: {} },
  },
];

const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
const fail = (id, code, message) => send({ jsonrpc: "2.0", id, error: { code, message } });
// When a reply has structuredContent, Codex gives the model only that, not the text (2026-12-04), so the
// text goes in it too as message: the fallback-model note, failures, "call again with video_id" hints.
const text = (t, extra = {}) => ({
  content: [{ type: "text", text: t }],
  ...extra,
  ...(extra.structuredContent ? { structuredContent: { ...extra.structuredContent, message: t } } : {}),
});

function slugify(s) {
  return (
    String(s)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "image"
  );
}

function extOf(buf) {
  if (buf[0] === 0x89 && buf[1] === 0x50) return "png";
  if (buf[0] === 0xff && buf[1] === 0xd8) return "jpg";
  if (buf.slice(0, 4).toString() === "RIFF" && buf.slice(8, 12).toString() === "WEBP") return "webp";
  return "png";
}

async function api(pathname, init = {}) {
  const key = process.env.OU_API_KEY;
  const res = await fetch(API + pathname, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      "X-Title": "OpenUncensored Desktop",
      ...(process.env.OU_INSTALL_ID ? { "X-OU-Install": process.env.OU_INSTALL_ID } : {}),
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
      ...(init.headers || {}),
    },
    // The router gives an image request up to 4 minutes on this host (Civitai edits can take 2); wait a bit longer.
    signal: AbortSignal.timeout(250000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body?.error?.message || `HTTP ${res.status}`);
  return body;
}

async function generateImage(args) {
  if (!process.env.OU_API_KEY) return text("No OpenUncensored API key is set in the app.", { isError: true });
  const prompt = String(args.prompt || "").trim();
  if (!prompt) return text("prompt is required.", { isError: true });
  if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
    return text(
      `Stopped automatic image retries after ${consecutiveErrors} consecutive failures to avoid wasting credits. ` +
        "Report the error to the user and ask how they want to proceed (or which model to try next).",
      { isError: true },
    );
  }
  const dir = path.resolve(String(args.directory || process.env.OU_IMAGE_DIR || process.cwd()));
  const refs = Array.isArray(args.reference_images) ? args.reference_images.map(String).filter(Boolean) : [];
  const model = String(args.model || (refs.length ? DEFAULT_EDIT_MODEL : DEFAULT_MODEL));
  const n = Math.max(1, Math.min(4, Number(args.n) || 1));
  const body = { model, prompt, n, response_format: "b64_json" };
  if (args.size && SIZES.includes(args.size)) body.size = args.size;
  if (args.negative_prompt) body.negative_prompt = String(args.negative_prompt);
  let isSelfReedit = false;
  if (refs.length) {
    // Reference images go to POST /images/edits as data URLs (read here, so the agent only names files).
    const now = Date.now();
    const images = [];
    for (const ref of refs) {
      // As named, or the file the model meant when it typed a space differently (U+202F in screenshot names).
      const named = path.resolve(path.isAbsolute(ref) ? ref : path.join(dir, ref));
      const file = findFile(named) || named;
      const madeAt = generatedFiles.get(file);
      if (madeAt && now - madeAt < SELF_REEDIT_WINDOW_MS) isSelfReedit = true;
      let buf;
      try {
        if (fs.statSync(file).size > MAX_REF_BYTES) return text(`${file} is larger than 20 MB.`, { isError: true });
        buf = fs.readFileSync(file);
      } catch {
        return text(`Reference image not found: ${file}`, { isError: true });
      }
      const ext = extOf(buf);
      const mime = ext === "jpg" ? "image/jpeg" : `image/${ext}`;
      images.push(`data:${mime};base64,${buf.toString("base64")}`);
    }
    if (isSelfReedit) {
      recentSelfReedits = recentSelfReedits.filter((t) => now - t < SELF_REEDIT_WINDOW_MS);
      if (recentSelfReedits.length >= MAX_SELF_REEDITS_IN_WINDOW) {
        return text(
          "You already generated and edited an image in this turn. Show the saved image to the user and wait for " +
            "their feedback instead of looping more paid re-edits automatically.",
          { isError: true },
        );
      }
    }
    body.images = images;
    if (typeof args.strength === "number") body.strength = args.strength;
  }
  let data;
  try {
    data = await api(refs.length ? "/images/edits" : "/images/generations", { method: "POST", body: JSON.stringify(body) });
  } catch (e) {
    consecutiveErrors += 1;
    return text(`Image ${refs.length ? "editing" : "generation"} failed: ${e.message}`, { isError: true });
  }
  fs.mkdirSync(dir, { recursive: true });
  const base = slugify(args.filename || prompt);
  const d = new Date();
  const two = (x) => String(x).padStart(2, "0");
  const stamp = `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`;
  const files = [];
  const savedAt = Date.now();
  for (const [i, item] of (data.data || []).entries()) {
    if (!item.b64_json) continue;
    const buf = Buffer.from(item.b64_json, "base64");
    const file = path.join(dir, `${base}-${stamp}${n > 1 ? `-${i + 1}` : ""}.${extOf(buf)}`);
    fs.writeFileSync(file, buf);
    files.push(file);
    generatedFiles.set(path.resolve(file), savedAt);
  }
  if (!files.length) {
    consecutiveErrors += 1;
    return text("The provider returned no image.", { isError: true });
  }
  consecutiveErrors = 0;
  if (isSelfReedit) recentSelfReedits.push(savedAt);
  const cost = data.ou && typeof data.ou.cost_usd === "number" ? data.ou.cost_usd : null;
  const failed = data.ou && data.ou.images_failed ? ` ${data.ou.images_failed} more failed.` : "";
  // The model that made it: when the one asked for refuses an edit on content grounds, the API makes it
  // with an uncensored one instead and says so in ou.note (tell the user, so they know which model it was).
  const used = (data.ou && typeof data.ou.model === "string" && data.ou.model) || model;
  const note = data.ou && typeof data.ou.note === "string" ? `\n${data.ou.note}` : "";
  return text(
    `Saved ${files.length} image${files.length > 1 ? "s" : ""} with ${used}${cost !== null ? ` (provider cost $${cost.toFixed(4)})` : ""}:\n${files.join("\n")}${failed}${note}`,
    { structuredContent: { files, model: used, cost_usd: cost } },
  );
}

async function listModels() {
  try {
    const body = await api("/images/models");
    const lines = (body.data || []).map((m) => {
      const ops = m.operations || ["generate"];
      const kind =
        m.edit_mode === "reference"
          ? ` [needs reference_images, up to ${m.max_input_images}]`
          : ops.includes("edit")
            ? " [also image to image with one reference_images entry]"
            : "";
      return `${m.id}: ${m.name}, about $${Number(m.price_per_image_usd).toFixed(4)} per image.${kind} ${m.description || ""}`;
    });
    return text(lines.join("\n") || "No image models are available right now.");
  } catch (e) {
    return text(`Could not list image models: ${e.message}`, { isError: true });
  }
}

async function handle(msg) {
  const { id, method, params } = msg;
  if (method === "initialize") {
    return reply(id, {
      protocolVersion: (params && params.protocolVersion) || "2025-06-18",
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "open-uncensored-images", version: "1.0.0" },
    });
  }
  if (method === "tools/list") return reply(id, { tools: TOOLS });
  if (method === "tools/call") {
    const name = params && params.name;
    const args = (params && params.arguments) || {};
    if (name === "generate_image") return reply(id, await generateImage(args));
    if (name === "list_image_models") return reply(id, await listModels());
    return fail(id, -32602, `Unknown tool ${name}`);
  }
  if (method === "ping") return reply(id, {});
  if (id !== undefined && id !== null) return fail(id, -32601, `Method not found: ${method}`);
}

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  handle(msg).catch((e) => msg.id !== undefined && fail(msg.id, -32603, String(e && e.message ? e.message : e)));
});
