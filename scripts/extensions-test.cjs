// Checks electron/extensions.cjs (Settings > Skills and Plugins).
//   node scripts/extensions-test.cjs
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const ext = require("../electron/extensions.cjs");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ou-ext-test-"));
const skills = path.join(tmp, "skills");
const crypt = { encrypt: (v) => "x:" + Buffer.from(v).toString("base64"), decrypt: (v) => Buffer.from(v.slice(2), "base64").toString() };
let passed = 0;
const t = (name, fn) => {
  fn();
  passed++;
  console.log("ok   ", name);
};

t("front matter: name and description, quotes removed", () => {
  assert.deepEqual(ext.parseSkill('---\nname: pdf\ndescription: "Use for PDFs: read, fill"\n---\nbody'), { name: "pdf", description: "Use for PDFs: read, fill" });
  assert.deepEqual(ext.parseSkill("no front matter"), { name: "", description: "" });
});

t("a new skill from the form is listed with its path", () => {
  const s = ext.createSkill(skills, { name: "Brand Voice", description: "Use when writing copy", instructions: "Write short sentences." });
  assert.equal(s.slug, "brand-voice");
  assert.equal(s.description, "Use when writing copy");
  assert.match(fs.readFileSync(s.path, "utf8"), /^---\nname: brand-voice\ndescription: "Use when writing copy"\n---\n\nWrite short sentences\.\n$/);
  assert.throws(() => ext.createSkill(skills, { name: "x", description: "", instructions: "y" }), /description/);
});

t("a skill folder is copied with its files, and re-importing replaces it", () => {
  const src = path.join(tmp, "src-skill");
  fs.mkdirSync(path.join(src, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(src, "SKILL.md"), "---\nname: pdf-tools\ndescription: Use for PDFs\n---\nRun scripts/fill.py\n");
  fs.writeFileSync(path.join(src, "scripts", "fill.py"), "print(1)\n");
  const s = ext.importSkillFolder(src, skills);
  assert.equal(s.slug, "pdf-tools");
  assert.ok(fs.existsSync(path.join(skills, "pdf-tools", "scripts", "fill.py")));
  fs.writeFileSync(path.join(src, "SKILL.md"), "---\nname: pdf-tools\ndescription: Use for PDF forms\n---\nv2\n");
  assert.equal(ext.importSkillFolder(src, skills).description, "Use for PDF forms");
  assert.throws(() => ext.importSkillFolder(tmp, skills), /no SKILL\.md/);
});

t("the prompt lists every skill with its file, and is empty without skills", () => {
  const p = ext.skillsPrompt(ext.listSkills(skills));
  assert.match(p, /# Skills/);
  assert.match(p, /- brand-voice: Use when writing copy \(file: .*brand-voice[\\/]SKILL\.md\)/);
  assert.match(p, /- pdf-tools: Use for PDF forms/);
  assert.equal(ext.skillsPrompt([]), "");
  assert.ok(ext.removeSkill(skills, "pdf-tools"));
  assert.ok(!ext.removeSkill(skills, "../etc"));
  assert.deepEqual(ext.listSkills(skills).map((s) => s.slug), ["brand-voice"]);
});

t("command lines split like a shell, quotes kept together", () => {
  assert.deepEqual(ext.splitCommand('npx -y @mcp/fs "/Users/me/My Docs" --x=\'a b\''), ["npx", "-y", "@mcp/fs", "/Users/me/My Docs", "--x=a b"]);
  assert.deepEqual(ext.splitCommand('cmd ""'), ["cmd", ""]);
  assert.throws(() => ext.splitCommand('cmd "open'), /quote/);
});

t("plugins: names checked, built-in names and bad URLs refused", () => {
  assert.throws(() => ext.normalizePlugin({ name: "web", kind: "command", command: "x" }), /built-in/);
  assert.throws(() => ext.normalizePlugin({ name: "Bad Name", kind: "command", command: "x" }), /Name/);
  assert.throws(() => ext.normalizePlugin({ name: "a", kind: "url", url: "http://example.com/mcp" }), /https/);
  assert.ok(ext.normalizePlugin({ name: "a", kind: "url", url: "http://localhost:3000/mcp" }));
  assert.throws(() => ext.normalizePlugin({ name: "a", kind: "command", command: "x", env: "NOEQUALS" }), /KEY=value/);
});

t("config.toml gets servers with variable names only; secrets go to the environment", () => {
  const file = path.join(tmp, "plugins.json");
  ext.savePlugin(file, { name: "files", kind: "command", command: "npx -y @mcp/fs ~/Docs", env: "ROOT=/tmp\nAPI_KEY=sekret" }, crypt);
  ext.savePlugin(file, { name: "notion", kind: "url", url: "https://mcp.notion.test/mcp", token: "tok-123" }, crypt);
  const raw = fs.readFileSync(file, "utf8");
  assert.ok(!raw.includes("sekret") && !raw.includes("tok-123"), "secrets are stored encrypted");
  const list = ext.listPlugins(file);
  const toml = ext.pluginsToml(list, { isWin: false });
  assert.match(toml, /\[mcp_servers\.files\]\ncommand = "npx"\nargs = \["-y", "@mcp\/fs", "~\/Docs"\]\nenv_vars = \["ROOT", "API_KEY"\]/);
  assert.match(toml, /\[mcp_servers\.notion\]\nurl = "https:\/\/mcp\.notion\.test\/mcp"\nbearer_token_env_var = "OU_PLUGIN_TOKEN_NOTION"/);
  assert.ok(!toml.includes("sekret") && !toml.includes("tok-123"));
  assert.match(ext.pluginsToml(list, { isWin: true }), /command = "npx\.cmd"/);
  assert.deepEqual(ext.pluginEnv(file, crypt), { ROOT: "/tmp", API_KEY: "sekret", OU_PLUGIN_TOKEN_NOTION: "tok-123" });
  ext.setPluginEnabled(file, "files", false);
  assert.ok(!ext.pluginsToml(ext.listPlugins(file)).includes("mcp_servers.files"));
  assert.deepEqual(ext.pluginEnv(file, crypt), { OU_PLUGIN_TOKEN_NOTION: "tok-123" });
  ext.removePlugin(file, "notion");
  assert.deepEqual(ext.listPlugins(file).map((p) => p.name), ["files"]);
});

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${passed} passed`);
