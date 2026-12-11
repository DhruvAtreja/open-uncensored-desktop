import { marked } from "marked";

// Shared types, the OpenUncensored API calls and safe markdown.

export const SITE = "https://openuncensored.com";
export const API = "https://api.openuncensored.com/v1"; // straight to the router (no 120 s cut)

export interface ModelInfo {
  id: string;
  name: string;
  rank: number | null;
  score: number | null;
  agentic?: number;
  intelligence?: number;
}

export type AgentItem =
  | { kind: "message"; id: string; text: string }
  | { kind: "reasoning"; id: string; text: string }
  | { kind: "command"; id: string; command: string; output: string; exitCode: number | null; running: boolean }
  | { kind: "file"; id: string; summary: string }
  | { kind: "image"; id: string; prompt: string; model: string; files: string[]; error: string; running: boolean }
  | { kind: "video"; id: string; prompt: string; model: string; files: string[]; error: string; running: boolean }
  // The web tool (electron/web-tool.cjs): a search (target = the query, with the links found) or a page read (target = its URL).
  | { kind: "web"; id: string; action: "search" | "read"; target: string; results: { title: string; url: string }[]; error: string; running: boolean }
  | { kind: "error"; id: string; text: string };

// Agent errors in plain words. The agent is built on the open source Codex CLI, but users never need to
// know that: its log prefixes and internal names are removed, and the errors we know get a sentence.
export function agentError(raw: string): string {
  let text = String(raw ?? "");
  // API errors arrive as JSON ({"error": {"message": ...}}): keep just the message.
  const quoted = text.match(/"message"\s*:\s*"((?:[^"\\]|\\.)*)"/);
  if (quoted) {
    try {
      text = JSON.parse(`"${quoted[1]}"`);
    } catch {
      text = quoted[1];
    }
  }
  if (/maximum context length|context[_ ]length[_ ]exceeded|prompt is too long|too many (input )?tokens/i.test(text)) {
    return "This conversation is too long for the model. Start a new conversation, or branch from an earlier message.";
  }
  if (/already has an active writer|thread-store conflict/i.test(text)) {
    return "The previous task in this conversation was still stopping. Send your message again.";
  }
  if (/\b(401|unauthori[sz]ed|invalid api key)\b/i.test(text)) return "Your API key was not accepted. Check it in Settings.";
  if (/\b402\b|insufficient|out of credit/i.test(text)) return "You are out of credit. Add credit to keep going.";
  const lines = text
    .split("\n")
    // Noise in the agent's log: its stdin note, and tool calls it was refused and already told about.
    .filter((l) => !/Reading additional input from stdin|tools::router|failed to record rollout items/i.test(l))
    .map((l) => l.replace(/^\s*\d{4}-\d\d-\d\dT[\d:.]+Z\s+(ERROR|WARN|INFO|DEBUG|TRACE)\s+[\w:]+:\s*/, "")) // log prefixes
    .map((l) => l.replace(/\bcodex[\w-]*(::[\w]+)*/gi, "agent").replace(/\s*\(code -?\d+\)$/, ""))
    .filter((l) => l.trim());
  return [...new Set(lines)].slice(-4).join("\n") || "The agent stopped.";
}

// Saved conversations can hold steps marked as running from a run that ended without saying so (the app
// was closed or crashed, or the run was stopped). On load and on Stop they are marked as finished.
export function settleRunning(turns: Turn[]): Turn[] {
  const isRunning = (i: AgentItem) => (i.kind === "command" || i.kind === "image" || i.kind === "video" || i.kind === "web") && i.running;
  if (!turns.some((t) => t.items?.some(isRunning))) return turns;
  return turns.map((t) =>
    t.items?.some(isRunning)
      ? {
          ...t,
          items: t.items.map((i) =>
            (i.kind === "command" || i.kind === "web") && i.running
              ? { ...i, running: false }
              : (i.kind === "image" || i.kind === "video") && i.running
                ? { ...i, running: false, error: i.files.length ? i.error : "Stopped." }
                : i,
          ),
        }
      : t,
  );
}

export interface Turn {
  role: "user" | "assistant";
  text: string; // chat text, or the user's prompt in agent mode
  items?: AgentItem[]; // agent mode: what the agent did
  model?: string;
  error?: string;
}

export interface Conversation {
  id: string;
  kind: "chat" | "agent";
  title: string;
  model: string;
  folder?: string; // agent mode: the project folder
  threadId?: string; // agent mode: Codex thread to resume
  named?: boolean; // the user renamed it: never auto-title over it
  modelPicked?: boolean; // the user chose the model: never switch it to the current #1
  pinned?: boolean; // shown in the sidebar's Pinned section, above Recent
  branchedFrom?: { id: string; title: string }; // made with "Branch from here" / "Edit in a branch"
  draft?: string; // text to put in the composer when the conversation opens (an edited or rewound message)
  shared?: { id: string; url: string; turns: number }; // its public link (Share), and how many turns it had then
  contextTokens?: number; // estimated size of its last request to the model (the relay's "live.wait"), for the model-switch note
  turns: Turn[];
  updated: number;
}

export interface UpdateState {
  status: "idle" | "checking" | "downloading" | "ready" | "installing" | "error";
  version?: string; // the new version
  current?: string; // this app's version
  message?: string;
}

// Settings > Appearance. "dark" is the default; "system" follows the OS (electron/main.cjs, nativeTheme.themeSource).
export type Theme = "system" | "light" | "dark";

// Settings > Skills and Plugins (electron/extensions.cjs).
export type Skill = { slug: string; name: string; description: string; path: string };
export type Plugin = { name: string; kind: "command" | "url"; command?: string; args?: string[]; env?: string[]; url?: string; hasToken?: boolean; enabled: boolean };
export type PluginForm = { name: string; kind: "command" | "url"; command?: string; env?: string; url?: string; token?: string };

declare global {
  interface Window {
    ou: {
      platform: string;
      getKey(): Promise<string | null>;
      setKey(key: string | null): Promise<void>;
      copyKey(): Promise<boolean>;
      redeemPromo(code: string): Promise<{ key?: string; credits_cents?: number; error?: string }>;
      previousKey(): Promise<string | null>;
      swapKey(): Promise<string | null>;
      getTheme(): Promise<Theme>;
      setTheme(theme: Theme): Promise<Theme>;
      listSkills(): Promise<Skill[]>;
      importSkill(): Promise<{ skill?: Skill; error?: string } | null>;
      createSkill(form: { name: string; description: string; instructions: string }): Promise<{ skill?: Skill; error?: string }>;
      removeSkill(slug: string): Promise<boolean>;
      showSkills(): Promise<string>;
      listPlugins(): Promise<Plugin[]>;
      savePlugin(form: PluginForm): Promise<{ plugin?: Plugin; error?: string }>;
      removePlugin(name: string): Promise<boolean>;
      enablePlugin(name: string, on: boolean): Promise<boolean>;
      getModelsCache(): Promise<ModelInfo[]>;
      setModelsCache(list: ModelInfo[]): Promise<void>;
      getBalanceCache(): Promise<{ usd: number; promo: boolean; at?: number } | null>;
      setBalanceCache(b: { usd: number; promo: boolean }): Promise<void>;
      getConversations(): Promise<Conversation[]>;
      setConversations(list: Conversation[]): Promise<void>;
      pickFolder(): Promise<string | null>;
      pickFiles(): Promise<string[]>;
      defaultFolder(): Promise<string>;
      openUrl(url: string): Promise<void>;
      readImage(file: string): Promise<string | null>;
      openImage(file: string): Promise<void>;
      readVideo(file: string): Promise<Uint8Array | null>;
      openVideo(file: string): Promise<void>;
      pasteImage(bytes: ArrayBuffer, type: string): Promise<string | null>;
      saveFile(bytes: ArrayBuffer, name: string): Promise<string | null>;
      plainPath(file: string): Promise<string>;
      pathForFile(file: File): string;
      showFile(file: string): Promise<void>;
      request(opts: { url: string; method?: string; body?: unknown; auth?: boolean; claim?: string }): Promise<{ status: number; json: unknown }>;
      startChat(opts: { streamId: string; model: string; messages: { role: string; content: string }[] }): Promise<boolean>;
      stopChat(streamId: string): Promise<boolean>;
      onChatEvent(fn: (p: { streamId: string; type: string; text?: string; message?: string; status?: number; model?: string | null; stopped?: boolean }) => void): () => void;
      startAgent(opts: { runId: string; threadId?: string; prompt: string; cwd: string; model: string }): Promise<{ ok?: boolean; error?: string }>;
      stopAgent(runId: string): Promise<boolean>;
      onAgentEvent(fn: (p: { runId: string; event: Record<string, unknown> }) => void): () => void;
      getUpdate(): Promise<UpdateState>;
      checkForUpdate(): Promise<void>;
      installUpdate(): Promise<boolean>;
      onUpdate(fn: (s: UpdateState) => void): () => void;
      copyText(text: string): Promise<boolean>;
      shareApp(how: "sheet" | "copy"): Promise<"menu" | "copied">;
      logShare(what: "conversation"): Promise<void>;
    };
  }
}

export const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);

// Attachments travel in the message text after what the user typed, as <image_attached>path</image_attached>
// or <file_attached>path</file_attached>, so the agent (and a branch's agent, which gets the text) knows
// where each file is. The app shows them as thumbnails and chips, never as paths.
export type Attachment = { file: string; image: boolean };
const ATTACHED = /\n*<(image|file)_attached>([^<]+)<\/\1_attached>/g;
export const withAttachments = (text: string, list: Attachment[]) =>
  [text, ...list.map((a) => (a.image ? `<image_attached>${a.file}</image_attached>` : `<file_attached>${a.file}</file_attached>`))]
    .filter(Boolean)
    .join("\n\n");
export function splitAttachments(text: string): { text: string; attachments: Attachment[] } {
  const attachments = [...text.matchAll(ATTACHED)].map((m) => ({ image: m[1] === "image", file: m[2].trim() }));
  return { text: text.replace(ATTACHED, "").trim(), attachments };
}
export const baseName = (file: string) => file.split(/[\\/]/).pop() ?? file;
// System temp folders other apps hand files out of (macOS screenshot thumbnails, files dragged out of
// Mail or an archive): the agent may not be allowed to read them and they vanish soon, so they are copied.
export const isEphemeralPath = (file: string) =>
  /[\\/](TemporaryItems|NSIRD_[^\\/]*|com\.apple\.[^\\/]*|Temp[\\/]+\{?[0-9A-F-]{8,}\}?)[\\/]/i.test(file) ||
  (/^\/(private\/)?var\/folders\/|[\\/]AppData[\\/]Local[\\/]Temp[\\/]/i.test(file) && !/[\\/]OpenUncensored[\\/]/.test(file));

export const isShownImage = (file: string) => /\.(png|jpe?g|webp)$/i.test(file); // what image:read shows

// Model output is untrusted (a web page the agent read can put words in it): raw HTML in it is shown as
// text, never rendered, and only http(s) links stay links. They open in the browser (target="_blank" goes
// to the main process's window-open handler, which hands http(s) to the system browser), never inside the
// app window. Links with any other scheme (file:, javascript:, data:, relative paths...) show as their text,
// as on the website's shared conversation page.
const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const webUrl = (href: string) => {
  try {
    const u = new URL(href.trim());
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
  } catch {
    return null; // relative, or not a URL
  }
};
marked.use({
  renderer: {
    html: ({ text }) => escape(text),
    link({ href, tokens }) {
      const text = this.parser.parseInline(tokens);
      const url = webUrl(href);
      return url ? `<a href="${escape(url)}" target="_blank" rel="noopener noreferrer">${text}</a>` : text;
    },
    // Never load a picture from the web by itself: an image's address can carry data out (a page the agent read
    // could make the model write the key into one, advisory GHSA-wwm9-6q5v-53g5), and the window's CSP allows no
    // remote images anyway. It shows as a link to open in the browser, naming the site it comes from.
    image({ href, text }) {
      const url = webUrl(href);
      if (!url) return escape(text || "");
      const host = new URL(url).host;
      return `<a href="${escape(url)}" target="_blank" rel="noopener noreferrer">${escape(text ? `Image: ${text}` : "Image")} (${escape(host)})</a>`;
    },
    // Models often put a URL in backticks, and code is never linked: a code span that is just one http(s)
    // URL is a link too (same rules as above), still shown as code. Anything else renders as plain code.
    codespan({ text }) {
      const url = /^https?:\/\/\S+$/i.test(text.trim()) ? webUrl(text) : null;
      return url ? `<a href="${escape(url)}" target="_blank" rel="noopener noreferrer"><code>${escape(text)}</code></a>` : false;
    },
  },
});
export const md = (text: string) => marked.parse(text, { async: false }) as string;

const get = async (url: string, auth = false) => (await window.ou.request({ url, auth })).json as Record<string, unknown>;

// The model list is cached on disk (main process) so the picker is never empty: on 2026-11-18 the app
// opened while the API was restarting for a deploy (about 40 s), its one request failed, and models and
// balance stayed blank until the app was relaunched. Now the cached list shows at once, and App retries
// until a fresh one loads.
export const cachedModels = (): Promise<ModelInfo[]> => window.ou.getModelsCache().catch(() => []);
export const saveModels = (list: ModelInfo[]) => window.ou.setModelsCache(list).catch(() => {});
/** The last balance saved for the current key (null if none, or it belongs to another key). */
export const cachedBalance = () => window.ou.getBalanceCache().catch(() => null);
export const saveBalance = (b: { usd: number; promo: boolean }) => window.ou.setBalanceCache(b).catch(() => {});

// Throws when the API does not answer, so the caller can retry. The rankings (from the website) only
// add scores and ranks: without them the models still load, unranked. The list is asked for with the
// key, so a key allowed to see models still being tested (the router's OU_PREVIEW_CUSTOMERS) gets them too.
export async function fetchModels(): Promise<ModelInfo[]> {
  const [rankings, catalog] = await Promise.all([get(`${SITE}/api/rankings.json`).catch(() => ({}) as Record<string, unknown>), get(`${API}/models`, true)]);
  if (!Array.isArray(catalog.data) || catalog.data.length === 0) throw new Error("model list unavailable");
  const scores = new Map<string, Record<string, unknown>>(
    ((rankings.models as Record<string, unknown>[]) ?? []).map((m) => [m.id as string, m]),
  );
  return ((catalog.data as { id: string; name?: string }[]) ?? [])
    .map((m) => {
      const s = scores.get(m.id) ?? scores.get(m.id.replace(/-thinking$/, ""));
      return {
        id: m.id,
        name: (s?.name as string) || m.name || m.id,
        rank: m.id.endsWith("-thinking") ? null : ((s?.rank as number | null) ?? null),
        score: (s?.score as number | undefined) ?? null,
        agentic: s?.agentic as number | undefined,
        intelligence: s?.intelligence as number | undefined,
      };
    })
    .sort((a, b) => (a.rank ?? 999) - (b.rank ?? 999) || a.name.localeCompare(b.name));
}

// A short title for a conversation, written by a fast model from the first message.
export async function suggestTitle(prompt: string): Promise<string | null> {
  const r = await window.ou.request({
    url: `${API}/chat/completions`,
    method: "POST",
    body: {
      model: "venice-uncensored",
      max_tokens: 20,
      temperature: 0.2,
      messages: [
        { role: "system", content: "You name chat conversations. You never answer or continue the conversation." },
        {
          role: "user",
          content: `<conversation>\nUser: ${prompt.slice(0, 2000)}\n</conversation>\n\nGive this conversation a short title of 2 to 6 words, like a chat app sidebar would. Output only the title.`,
        },
      ],
    },
  });
  const text = (r.json as { choices?: { message?: { content?: string } }[] }).choices?.[0]?.message?.content ?? "";
  const title = text.replace(/["'*#]/g, "").split("\n").find((l) => l.trim())?.trim().replace(/[.:]$/, "");
  // Anything longer than a title means the model answered instead: keep the prompt-based title.
  return r.status === 200 && title && title.split(/\s+/).length <= 8 ? title : null;
}

export async function balance(): Promise<{ usd: number; promo: boolean } | null> {
  const r = await window.ou.request({ url: `${API}/credits` });
  const data = (r.json as { data?: { remaining_usd?: unknown; promo?: unknown } }).data;
  const usd = data?.remaining_usd;
  // promo: a key from a promo code, which works only in this app and is never topped up
  return r.status === 200 && typeof usd === "number" ? { usd, promo: data?.promo === true } : null;
}

// Feedback goes to the site's feedback box (emailed to the team, stored), sent with the key so it is
// tied to the account, and tagged with the app version, OS and the model in use.
export const FEEDBACK_KINDS = [
  { id: "bug", label: "Something broke" },
  { id: "feature", label: "Idea" },
  { id: "model_request", label: "Model request" },
  { id: "other", label: "Other" },
] as const;

export async function sendFeedback(f: {
  message: string;
  category: string;
  contact: string;
  model?: string;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const u = await window.ou.getUpdate().catch(() => null);
  const os = window.ou.platform === "win32" ? "Windows" : window.ou.platform === "darwin" ? "Mac" : window.ou.platform;
  const r = await window.ou.request({
    url: `${SITE}/api/feedback`,
    method: "POST",
    body: {
      message: f.message,
      category: f.category,
      contact: f.contact,
      model: f.model ?? "",
      agent: `OpenUncensored desktop ${u?.current ?? ""} (${os})`.replace("  ", " "),
      source: "desktop",
    },
  });
  if (r.status === 201) return { ok: true };
  const err = (r.json as { error?: unknown }).error;
  const msg = typeof err === "string" ? err : (err as { message?: string } | undefined)?.message;
  return { ok: false, error: msg || (r.status ? `Could not send (error ${r.status}).` : "No connection. Try again.") };
}

// Sharing a conversation publishes a read-only copy at openuncensored.com/share/<id> (router /v1/shares):
// the user's messages and the replies, as text. Commands, reasoning, files and images stay on this
// computer, attachments and pictures are only counted, and home-folder paths in the text become ~.
export type SharedMessage = { role: "user" | "assistant"; content: string };
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const hideHome = (s: string) => s.replace(/(\/Users\/|\/home\/|[A-Za-z]:\\Users\\)[^/\\\s]+/g, "~");
export function shareMessages(convo: Conversation): SharedMessage[] {
  const out: SharedMessage[] = [];
  for (const t of convo.turns) {
    const parts: string[] = [];
    if (t.role === "user") {
      const { text, attachments } = splitAttachments(t.text);
      const images = attachments.filter((a) => a.image).length;
      parts.push(text);
      if (images) parts.push(`[${plural(images, "image")} attached]`);
      if (attachments.length - images) parts.push(`[${plural(attachments.length - images, "file")} attached]`);
    } else {
      if (t.items?.length) {
        for (const i of t.items) if (i.kind === "message") parts.push(i.text);
        const made = t.items.reduce((n, i) => n + (i.kind === "image" ? i.files.length : 0), 0);
        if (made) parts.push(`[${plural(made, "image")} made, not included]`);
        const clips = t.items.reduce((n, i) => n + (i.kind === "video" ? i.files.length : 0), 0);
        if (clips) parts.push(`[${plural(clips, "video")} made, not included]`);
      } else parts.push(t.text);
    }
    const content = parts.filter((p) => p && p.trim()).join("\n\n");
    if (content) out.push({ role: t.role, content: hideHome(content) });
  }
  return out;
}

const apiError = (r: { status: number; json: unknown }, what: string) => {
  const err = (r.json as { error?: { message?: string } | string } | null)?.error;
  const msg = typeof err === "string" ? err : err?.message;
  return new Error(msg || (r.status ? `Could not ${what} (error ${r.status}).` : "No connection. Try again."));
};

export async function createShare(convo: Conversation): Promise<{ id: string; url: string }> {
  const r = await window.ou.request({
    url: `${API}/shares`,
    method: "POST",
    auth: true,
    body: { title: convo.title, model: convo.model, messages: shareMessages(convo) },
  });
  const body = r.json as { id?: string; url?: string };
  if (r.status !== 201 || !body?.id || !body.url) throw apiError(r, "share");
  return { id: body.id, url: body.url };
}

export async function deleteShare(id: string): Promise<void> {
  const r = await window.ou.request({ url: `${API}/shares/${id}`, method: "DELETE", auth: true });
  if (r.status !== 200 && r.status !== 404) throw apiError(r, "delete the link"); // 404: already gone
}

// Buying credits without the website: a payment link for the human, then poll for the key.
export async function startPurchase(credits: number, key?: string) {
  const r = await window.ou.request({
    url: `${SITE}/api/agent/checkout`,
    method: "POST",
    auth: false,
    body: { credits, ...(key ? { key } : {}) },
  });
  const body = r.json as { payment_url: string; session_id: string; claim_token: string; error?: string };
  if (r.status !== 200) throw new Error(body.error ?? `HTTP ${r.status}`);
  return body;
}

export async function pollPurchase(sessionId: string, claim: string) {
  // The claim token goes in the body of a GET-like call through the main process.
  const r = await window.ou.request({ url: `${SITE}/api/agent/checkout/${sessionId}`, auth: false, claim });
  return r.json as { status: string; api_key?: string | null; balance_cents?: number; error?: string };
}

// What a branched conversation tells the agent the first time: the conversation so far, compact,
// because the branch starts a new agent session that has not seen any of it. Newest turns are kept
// when it is long.
export function branchContext(turns: Turn[], maxChars = 40_000): string {
  const parts = turns.map((t) => {
    if (t.role === "user") return `User: ${t.text}`;
    const lines: string[] = [];
    for (const it of t.items ?? []) {
      if (it.kind === "message") lines.push(it.text);
      else if (it.kind === "command") lines.push(`[ran: ${it.command}${it.exitCode ? ` (exit ${it.exitCode})` : ""}]${it.output ? `\n${it.output.slice(-1500)}` : ""}`);
      else if (it.kind === "file") lines.push(`[edited files: ${it.summary}]`);
      else if (it.kind === "image") lines.push(`[generated image${it.files.length ? `: ${it.files.join(", ")}` : ""} with ${it.model}: ${it.prompt}]`);
      else if (it.kind === "web") lines.push(it.action === "search" ? `[searched the web: ${it.target}]` : `[read page: ${it.target}]`);
      else if (it.kind === "video") lines.push(`[generated video${it.files.length ? `: ${it.files.join(", ")}` : ""} with ${it.model}: ${it.prompt}]`);
      else if (it.kind === "error") lines.push(`[error: ${it.text}]`);
    }
    if (t.text) lines.push(t.text);
    return `You: ${lines.join("\n") || "(no reply)"}`;
  });
  let text = parts.join("\n\n");
  if (text.length > maxChars) text = "(earlier turns omitted)\n\n" + text.slice(text.length - maxChars);
  return (
    "This conversation was branched from an earlier one. Here is that conversation so far, for context. You are " +
    "in the same working folder, so files it created or changed may already exist.\n\n<conversation>\n" +
    text +
    "\n</conversation>\n\nThe user's new message:\n"
  );
}

