// Settings > Skills and Settings > Plugins (electron/extensions.cjs). Both take effect from the next message: the
// agent reads its config and prompt at the start of each run.
import { useEffect, useState } from "react";
import { Spinner } from "./icons";
import type { Plugin, PluginForm, Skill } from "./lib";

const input =
  "w-full min-w-0 rounded-lg border border-tint/10 bg-ink px-3 py-2 text-[12.5px] outline-none transition-colors placeholder:text-fg-3 focus:border-focus";
const mono = `${input} font-mono text-[12px]`;
const primary = "flex items-center gap-1.5 rounded-lg bg-fg px-3.5 py-1.5 text-[12.5px] font-medium text-ink transition-opacity disabled:opacity-30";
const secondary =
  "rounded-md border border-tint/10 px-2.5 py-1 text-[12px] text-fg-2 transition-colors hover:border-tint/25 hover:text-fg disabled:opacity-40";
const quiet = "text-[12px] text-fg-3 transition-colors hover:text-fg";

export function SkillsSettings() {
  const [skills, setSkills] = useState<Skill[]>([]);
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState({ name: "", description: "", instructions: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const reload = () => window.ou.listSkills().then(setSkills);
  useEffect(() => {
    void reload();
  }, []);

  const importFolder = async () => {
    setError("");
    const r = await window.ou.importSkill();
    if (r?.error) setError(r.error);
    await reload();
  };
  const create = async () => {
    setBusy(true);
    setError("");
    const r = await window.ou.createSkill(form);
    setBusy(false);
    if (r.error) return setError(r.error);
    setForm({ name: "", description: "", instructions: "" });
    setAdding(false);
    await reload();
  };

  return (
    <div>
      <p className="mb-2.5 text-[11.5px] leading-relaxed text-fg-3">
        Instructions the agent follows for a kind of task: a folder with a SKILL.md, as in Codex or Claude Code. Used from your next
        message.
      </p>
      {skills.length > 0 && (
        <ul className="mb-2.5 divide-y divide-tint/[0.06] rounded-lg border border-tint/[0.08]">
          {skills.map((s) => (
            <li key={s.slug} className="flex items-start justify-between gap-3 px-3 py-2">
              <div className="min-w-0">
                <p className="truncate text-[12.5px] font-medium">{s.name}</p>
                {s.description && <p className="mt-0.5 line-clamp-2 text-[11.5px] text-fg-3">{s.description}</p>}
              </div>
              <button onClick={() => window.ou.removeSkill(s.slug).then(reload)} className={`${quiet} shrink-0 hover:text-bad`}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      {adding ? (
        <div className="grid gap-2 rounded-lg border border-tint/[0.08] p-3">
          <input className={input} placeholder="Name, e.g. brand-voice" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          <input
            className={input}
            placeholder="When to use it, e.g. Use when writing marketing copy"
            value={form.description}
            onChange={(e) => setForm({ ...form, description: e.target.value })}
          />
          <textarea
            className={`${input} min-h-[110px] resize-y`}
            placeholder="Instructions for the agent"
            value={form.instructions}
            onChange={(e) => setForm({ ...form, instructions: e.target.value })}
          />
          <div className="flex items-center gap-2">
            <button onClick={create} disabled={busy || !form.name.trim()} className={primary}>
              {busy && <Spinner className="h-3 w-3" />}
              Save skill
            </button>
            <button onClick={() => setAdding(false)} className={quiet}>
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          <button onClick={() => setAdding(true)} className={secondary}>
            New skill
          </button>
          <button onClick={importFolder} className={secondary}>
            Add from folder…
          </button>
          <button onClick={() => window.ou.showSkills()} className={secondary}>
            Open skills folder
          </button>
        </div>
      )}
      {error && <p className="mt-2 text-[12px] text-bad">{error}</p>}
    </div>
  );
}

const describe = (p: Plugin) => (p.kind === "url" ? p.url : [p.command, ...(p.args ?? [])].join(" "));

export function PluginsSettings() {
  const [plugins, setPlugins] = useState<Plugin[]>([]);
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState<PluginForm>({ name: "", kind: "command", command: "", env: "", url: "", token: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const reload = () => window.ou.listPlugins().then(setPlugins);
  useEffect(() => {
    void reload();
  }, []);

  const save = async () => {
    setBusy(true);
    setError("");
    const r = await window.ou.savePlugin(form);
    setBusy(false);
    if (r.error) return setError(r.error);
    setForm({ name: "", kind: "command", command: "", env: "", url: "", token: "" });
    setAdding(false);
    await reload();
  };

  return (
    <div>
      <p className="mb-2.5 text-[11.5px] leading-relaxed text-fg-3">
        More tools for the agent from MCP servers: a command it starts on this computer, or a server URL. Used from your next message.
      </p>
      {plugins.length > 0 && (
        <ul className="mb-2.5 divide-y divide-tint/[0.06] rounded-lg border border-tint/[0.08]">
          {plugins.map((p) => (
            <li key={p.name} className="flex items-center justify-between gap-3 px-3 py-2">
              <div className="min-w-0">
                <p className={`truncate text-[12.5px] font-medium ${p.enabled ? "" : "text-fg-3"}`}>{p.name}</p>
                <p className="mt-0.5 truncate font-mono text-[11px] text-fg-3" title={describe(p)}>
                  {describe(p)}
                  {p.kind === "command" && p.env?.length ? `  ·  ${p.env.join(", ")}` : ""}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-3">
                <button
                  role="switch"
                  aria-checked={p.enabled}
                  aria-label={`${p.name} on`}
                  onClick={() => window.ou.enablePlugin(p.name, !p.enabled).then(reload)}
                  className={`relative h-[18px] w-[32px] rounded-full transition-colors ${p.enabled ? "bg-ok/70" : "bg-tint/15"}`}
                >
                  <span className={`absolute top-[2px] h-[14px] w-[14px] rounded-full bg-white transition-all ${p.enabled ? "left-[16px]" : "left-[2px]"}`} />
                </button>
                <button onClick={() => window.ou.removePlugin(p.name).then(reload)} className={`${quiet} hover:text-bad`}>
                  Remove
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {adding ? (
        <div className="grid gap-2 rounded-lg border border-tint/[0.08] p-3">
          <input className={mono} placeholder="name, e.g. files" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          <div role="radiogroup" aria-label="Plugin type" className="grid grid-cols-2 gap-1 rounded-lg border border-tint/[0.08] p-1">
            {(["command", "url"] as const).map((k) => (
              <button
                key={k}
                role="radio"
                aria-checked={form.kind === k}
                onClick={() => setForm({ ...form, kind: k })}
                className={`rounded-md py-1 text-[12px] transition-colors ${form.kind === k ? "bg-tint/[0.1] font-medium text-fg" : "text-fg-2 hover:text-fg"}`}
              >
                {k === "command" ? "Command" : "URL"}
              </button>
            ))}
          </div>
          {form.kind === "command" ? (
            <>
              <input
                className={mono}
                placeholder="npx -y @modelcontextprotocol/server-filesystem ~/Documents"
                value={form.command}
                onChange={(e) => setForm({ ...form, command: e.target.value })}
              />
              <textarea
                className={`${mono} min-h-[56px] resize-y`}
                placeholder={"Environment, one per line (optional)\nAPI_KEY=..."}
                value={form.env}
                onChange={(e) => setForm({ ...form, env: e.target.value })}
              />
            </>
          ) : (
            <>
              <input className={mono} placeholder="https://example.com/mcp" value={form.url} onChange={(e) => setForm({ ...form, url: e.target.value })} />
              <input
                className={mono}
                type="password"
                placeholder="Bearer token (optional)"
                value={form.token}
                onChange={(e) => setForm({ ...form, token: e.target.value })}
              />
            </>
          )}
          <p className="text-[11px] leading-relaxed text-fg-3">Secrets are stored encrypted on this computer and never shown again.</p>
          <div className="flex items-center gap-2">
            <button onClick={save} disabled={busy || !form.name.trim()} className={primary}>
              {busy && <Spinner className="h-3 w-3" />}
              Save plugin
            </button>
            <button onClick={() => setAdding(false)} className={quiet}>
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <button onClick={() => setAdding(true)} className={secondary}>
          Add plugin
        </button>
      )}
      {error && <p className="mt-2 text-[12px] text-bad">{error}</p>}
    </div>
  );
}
