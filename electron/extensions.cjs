// Custom skills and plugins for the agent (Settings > Skills / Plugins; 2026-12-05, from user feedback "add more
// organization features, skills, and plug ins", then Dhruv: "add this ... in settings to add custom skills and plugins").
//
// Skills: folders with a SKILL.md (the format Codex, Claude Code and others share: YAML front matter with a name and a
// description, then instructions; scripts or references may sit next to it). They live in <data>/skills/<slug>/. The
// agent prompt (main.cjs codexHome) lists each one with its path, and the agent reads the SKILL.md when a request
// matches. Codex's own skill listing stays off ([skills] include_instructions = false): it would also add Codex's
// built-in skills (image generation through OpenAI, OpenAI docs...), ~11 KB of prompt that does not apply here.
//
// Plugins: MCP servers that give the agent more tools, either a command it starts (stdio) or a URL (streamable HTTP).
// Saved in <data>/plugins.json with their secrets (environment values, URL tokens) encrypted by the caller (Electron
// safeStorage). config.toml gets the servers with only the names of those variables; the values reach the agent's
// process environment at launch (env_vars / bearer_token_env_var), so they are never written to the config.
// Plain Node, no Electron: scripts/extensions-test.cjs checks it.
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const MAX_SKILL_MD = 200 * 1024;
const MAX_SKILL_FOLDER = 50 * 1024 * 1024;
const RESERVED_PLUGINS = new Set(["images", "videos", "web"]); // the app's own tools (main.cjs codexHome)
const PLUGIN_NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const WIN_SHIMS = new Set(["npx", "npm", "pnpm", "yarn", "bunx"]); // .cmd launchers on Windows

const slugify = (s) =>
  String(s || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);

/** Front matter of a SKILL.md: {name, description} (simple `key: value` lines between --- markers). */
function parseSkill(text) {
  const out = { name: "", description: "" };
  const m = /^﻿?---\r?\n([\s\S]*?)\r?\n---/.exec(String(text || ""));
  if (!m) return out;
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z_-]+)\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;
    let v = kv[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (kv[1] === "name") out.name = v;
    if (kv[1] === "description") out.description = v;
  }
  return out;
}

function listSkills(dir) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const skills = [];
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith(".")) continue;
    const file = path.join(dir, e.name, "SKILL.md");
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const meta = parseSkill(text);
    skills.push({ slug: e.name, name: meta.name || e.name, description: meta.description, path: file });
  }
  return skills.sort((a, b) => a.name.localeCompare(b.name));
}

function folderSize(dir) {
  let total = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isSymbolicLink()) continue;
    total += e.isDirectory() ? folderSize(p) : fs.statSync(p).size;
    if (total > MAX_SKILL_FOLDER) return total;
  }
  return total;
}

/** Copies a skill folder (one with a SKILL.md) into `dir`, replacing a skill of the same name. */
function importSkillFolder(src, dir) {
  const md = path.join(src, "SKILL.md");
  if (!fs.existsSync(md)) throw new Error("That folder has no SKILL.md. Pick the skill's own folder.");
  if (fs.statSync(md).size > MAX_SKILL_MD) throw new Error("That SKILL.md is over 200 KB.");
  if (folderSize(src) > MAX_SKILL_FOLDER) throw new Error("That skill folder is over 50 MB.");
  const meta = parseSkill(fs.readFileSync(md, "utf8"));
  const slug = slugify(meta.name || path.basename(src));
  if (!slug) throw new Error("The skill needs a name (name: in SKILL.md, or the folder's name).");
  const dest = path.join(dir, slug);
  if (path.resolve(src) === path.resolve(dest)) return listSkills(dir).find((s) => s.slug === slug);
  fs.mkdirSync(dir, { recursive: true });
  fs.rmSync(dest, { recursive: true, force: true });
  fs.cpSync(src, dest, { recursive: true, dereference: false, filter: (p) => !path.basename(p).startsWith(".git") });
  return listSkills(dir).find((s) => s.slug === slug);
}

/** Writes a new skill from Settings' form: a SKILL.md with front matter and the instructions. */
function createSkill(dir, { name, description, instructions }) {
  const slug = slugify(name);
  if (!slug) throw new Error("Give the skill a name.");
  const desc = String(description || "").trim().replace(/\s+/g, " ");
  if (!desc) throw new Error("Say when the agent should use it (the description).");
  const body = String(instructions || "").trim();
  if (!body) throw new Error("Write the skill's instructions.");
  const text = `---\nname: ${slug}\ndescription: ${JSON.stringify(desc)}\n---\n\n${body}\n`;
  if (Buffer.byteLength(text) > MAX_SKILL_MD) throw new Error("The instructions are over 200 KB.");
  fs.mkdirSync(path.join(dir, slug), { recursive: true });
  fs.writeFileSync(path.join(dir, slug, "SKILL.md"), text);
  return listSkills(dir).find((s) => s.slug === slug);
}

function removeSkill(dir, slug) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(String(slug))) return false;
  fs.rmSync(path.join(dir, slug), { recursive: true, force: true });
  return true;
}

/** The part of the agent prompt that tells it about the user's skills ("" when there are none). */
function skillsPrompt(skills) {
  if (!skills.length) return "";
  const lines = skills.map((s) => `- ${s.name}: ${s.description || "(no description)"} (file: ${s.path})`);
  return (
    "\n\n# Skills\n\nThe user installed these skills. A skill is a SKILL.md file with instructions for a kind of task. " +
    "When the user's request matches a skill's description, or names the skill, read its SKILL.md in full before you " +
    "start and follow it; files it mentions are in the same folder. Do not read a skill that does not apply.\n\n" +
    lines.join("\n") +
    "\n"
  );
}

// ---------------------------------------------------------------------------------------------------- plugins

/** Splits a command line into words: spaces separate, quotes group, backslash escapes inside double quotes. */
function splitCommand(line) {
  const out = [];
  let cur = "";
  let quote = null;
  let any = false;
  const s = String(line || "").trim();
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === quote) quote = null;
      else if (c === "\\" && quote === '"' && (s[i + 1] === '"' || s[i + 1] === "\\")) cur += s[++i];
      else cur += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      any = true;
    } else if (/\s/.test(c)) {
      if (cur || any) out.push(cur);
      cur = "";
      any = false;
    } else cur += c;
  }
  if (quote) throw new Error("A quote in the command is not closed.");
  if (cur || any) out.push(cur);
  return out;
}

/** Parses "KEY=value" lines. */
function parseEnv(text) {
  const env = {};
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const at = line.indexOf("=");
    if (at <= 0) throw new Error(`"${line.slice(0, 40)}" is not KEY=value.`);
    const k = line.slice(0, at).trim();
    if (!ENV_NAME.test(k)) throw new Error(`"${k}" is not a valid variable name.`);
    env[k] = line.slice(at + 1).trim();
  }
  return env;
}

const tokenVar = (name) => `OU_PLUGIN_TOKEN_${name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;

/**
 * Checks a plugin from Settings' form and returns what is stored. Input: {name, kind: "command"|"url",
 * command (a command line), env (KEY=value lines), url, token}. Secrets come back separately, for encryption.
 */
function normalizePlugin(input) {
  const name = String(input?.name || "").trim().toLowerCase();
  if (!PLUGIN_NAME.test(name)) throw new Error("Name: lowercase letters, digits, - or _ (up to 40).");
  if (RESERVED_PLUGINS.has(name)) throw new Error(`"${name}" is the name of a built-in tool. Choose another.`);
  if (input?.kind === "url") {
    const url = String(input.url || "").trim();
    let u;
    try {
      u = new URL(url);
    } catch {
      throw new Error("That URL is not valid.");
    }
    if (u.protocol !== "https:" && !(u.protocol === "http:" && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(u.hostname))) {
      throw new Error("Use an https:// URL (http:// only for localhost).");
    }
    const token = String(input.token || "").trim();
    return { plugin: { name, kind: "url", url, enabled: input.enabled !== false }, secrets: token ? { [tokenVar(name)]: token } : {} };
  }
  const words = splitCommand(input?.command);
  if (!words.length) throw new Error("Enter the command that starts the plugin.");
  const env = parseEnv(input?.env);
  return {
    plugin: { name, kind: "command", command: words[0], args: words.slice(1), env: Object.keys(env), enabled: input?.enabled !== false },
    secrets: env,
  };
}

/** The [mcp_servers.*] tables for config.toml (enabled plugins only). */
function pluginsToml(plugins, { isWin = false } = {}) {
  const q = (s) => JSON.stringify(String(s));
  const out = [];
  for (const p of plugins) {
    if (!p.enabled || !PLUGIN_NAME.test(p.name) || RESERVED_PLUGINS.has(p.name)) continue;
    out.push(`[mcp_servers.${p.name}]`);
    if (p.kind === "url") {
      out.push(`url = ${q(p.url)}`);
      if (p.hasToken) out.push(`bearer_token_env_var = ${q(tokenVar(p.name))}`);
    } else {
      const cmd = isWin && WIN_SHIMS.has(p.command.toLowerCase()) ? `${p.command}.cmd` : p.command;
      out.push(`command = ${q(cmd)}`);
      out.push(`args = [${(p.args || []).map(q).join(", ")}]`);
      if ((p.env || []).length) out.push(`env_vars = [${p.env.map(q).join(", ")}]`);
    }
    out.push("startup_timeout_sec = 30", "tool_timeout_sec = 600", "");
  }
  return out.join("\n");
}

/**
 * plugins.json: {plugins: [...], secrets: {name: {VAR: encrypted value}}}. `crypt` = {encrypt(str)->base64,
 * decrypt(base64)->str}. Returns the list (with hasToken / env names, never values).
 */
function readPlugins(file) {
  try {
    const d = JSON.parse(fs.readFileSync(file, "utf8"));
    return { plugins: Array.isArray(d.plugins) ? d.plugins : [], secrets: d.secrets && typeof d.secrets === "object" ? d.secrets : {} };
  } catch {
    return { plugins: [], secrets: {} };
  }
}

function writePlugins(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(state, null, 2), { mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch {}
}

function listPlugins(file) {
  const { plugins, secrets } = readPlugins(file);
  return plugins.map((p) => ({ ...p, hasToken: p.kind === "url" && Boolean(secrets[p.name]?.[tokenVar(p.name)]) }));
}

function savePlugin(file, input, crypt) {
  const { plugin, secrets } = normalizePlugin(input);
  const state = readPlugins(file);
  const old = state.plugins.find((p) => p.name === plugin.name);
  // Editing without retyping secrets keeps the saved ones (Settings never shows them again).
  const kept = old && old.kind === plugin.kind ? state.secrets[plugin.name] || {} : {};
  const enc = {};
  for (const [k, v] of Object.entries(secrets)) enc[k] = v === "" && kept[k] ? kept[k] : crypt.encrypt(v);
  if (plugin.kind === "url" && !Object.keys(secrets).length && kept[tokenVar(plugin.name)] && input.keepToken !== false) {
    enc[tokenVar(plugin.name)] = kept[tokenVar(plugin.name)];
  }
  state.plugins = [...state.plugins.filter((p) => p.name !== plugin.name), plugin].sort((a, b) => a.name.localeCompare(b.name));
  state.secrets[plugin.name] = enc;
  writePlugins(file, state);
  return listPlugins(file).find((p) => p.name === plugin.name);
}

function removePlugin(file, name) {
  const state = readPlugins(file);
  state.plugins = state.plugins.filter((p) => p.name !== name);
  delete state.secrets[name];
  writePlugins(file, state);
  return true;
}

function setPluginEnabled(file, name, enabled) {
  const state = readPlugins(file);
  const p = state.plugins.find((x) => x.name === name);
  if (!p) return false;
  p.enabled = Boolean(enabled);
  writePlugins(file, state);
  return true;
}

/** Environment values the agent process needs for the enabled plugins (decrypted). */
function pluginEnv(file, crypt) {
  const { plugins, secrets } = readPlugins(file);
  const env = {};
  for (const p of plugins) {
    if (!p.enabled) continue;
    for (const [k, v] of Object.entries(secrets[p.name] || {})) {
      try {
        env[k] = crypt.decrypt(v);
      } catch {
        // unreadable (the OS keychain changed): the plugin starts without it and reports its own error
      }
    }
  }
  return env;
}

module.exports = {
  parseSkill,
  listSkills,
  importSkillFolder,
  createSkill,
  removeSkill,
  skillsPrompt,
  splitCommand,
  parseEnv,
  normalizePlugin,
  pluginsToml,
  listPlugins,
  savePlugin,
  removePlugin,
  setPluginEnabled,
  pluginEnv,
  tokenVar,
  RESERVED_PLUGINS,
};
