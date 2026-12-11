import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowUp, Chat, Check, ChevronRight, Clock, File, Folder, Gear, Globe, ImageIcon, Link, Pencil, Pin, Plus, Rewind, Search, Share, Sidebar, Spinner, Square, Terminal, Trash, VideoIcon, X } from "./icons";
import {
  agentError,
  type AgentItem,
  type Attachment,
  baseName,
  balance,
  cachedBalance,
  branchContext,
  type Conversation,
  FEEDBACK_KINDS,
  fetchModels,
  isEphemeralPath,
  isShownImage,
  md,
  type ModelInfo,
  pollPurchase,
  sendFeedback,
  settleRunning,
  splitAttachments,
  startPurchase,
  suggestTitle,
  uid,
  type Theme,
  type UpdateState,
  withAttachments,
  cachedModels,
  saveBalance,
  saveModels,
  createShare,
  deleteShare,
} from "./lib";

// A new conversation's title before the model names it: what the user typed, else what they attached.
const titleOf = (prompt: string) => {
  const m = splitAttachments(prompt);
  const t = m.text || (m.attachments[0]?.image ? "Image" : baseName(m.attachments[0]?.file ?? ""));
  return t.replace(/\s+/g, " ").slice(0, 60);
};
import logo from "./logo.svg";
import { ModelPicker } from "./ModelPicker";
import { PluginsSettings, SkillsSettings } from "./Extensions";

// Drives tools reliably through the agent; the default for new conversations.
// Windows draws its minimize/maximize/close buttons over the right of the 52px header; Mac puts its
// traffic lights on the left. Labels use the platform's modifier key.
const WIN = window.ou.platform === "win32";
const MOD = WIN ? "Ctrl+" : "⌘";

// How often the model list is fetched again while the app stays open (see the loading effect in App).
const MODELS_REFRESH_MS = 10 * 60 * 1000;

// New chats start on the #1 model in the rankings; this is only used until the list has loaded.
// New conversations start on DeepSeek V4.1 Flash 1017 whatever the hourly ranking says (it and GLM 5.3
// Flash trade #1 by a tenth of a point, and DeepSeek costs about a third as much per agent request).
// The current #1 only if DeepSeek ever drops out of the model list.
const DEFAULT_MODEL = "deepseek-v4.1-flash-1017-uncensored";
const topModel = (models: ModelInfo[]) =>
  !models.length || models.some((m) => m.id === DEFAULT_MODEL)
    ? DEFAULT_MODEL
    : (models.find((m) => m.rank === 1)?.id ?? DEFAULT_MODEL);
const PACKS = [1000, 2500, 5000];
// Emails a new key with the same credits to the address a purchase was paid with.
const RECOVER_URL = "https://openuncensored.com/credits/recover";
const DEFAULT_TITLE = "New conversation";

const folderName = (p?: string) => (p ? p.split("/").filter(Boolean).pop() ?? p : "");
function ago(ts: number) {
  const s = (Date.now() - ts) / 1000;
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

export default function App() {
  const [key, setKey] = useState<string | null | undefined>(undefined);
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [convos, setConvos] = useState<Conversation[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [credit, setCredit] = useState<number | null>(null);
  const [promo, setPromo] = useState(false); // the key came from a promo code (desktop only, no top-ups)
  const [settings, setSettings] = useState(false);
  const [feedback, setFeedback] = useState(false);
  const [appUpdate, setAppUpdate] = useState<UpdateState>({ status: "idle" });
  useEffect(() => {
    window.ou.getUpdate().then(setAppUpdate);
    return window.ou.onUpdate(setAppUpdate);
  }, []);
  const [sidebar, setSidebar] = useState(() => localStorage.getItem("ou.sidebar") !== "closed");
  const [width, setWidth] = useState(() => Number(localStorage.getItem("ou.sidebarWidth")) || 260);
  const [renaming, setRenaming] = useState<string | null>(null);
  useEffect(() => localStorage.setItem("ou.sidebar", sidebar ? "open" : "closed"), [sidebar]);
  useEffect(() => localStorage.setItem("ou.sidebarWidth", String(width)), [width]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "\\") {
        e.preventDefault();
        setSidebar((s) => !s);
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);
  const startResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const move = (ev: MouseEvent) => setWidth(Math.max(200, Math.min(440, ev.clientX)));
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      document.body.style.cursor = "";
    };
    document.body.style.cursor = "col-resize";
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };

  useEffect(() => {
    window.ou.getKey().then(setKey);
    // Empty, never-named conversations left from earlier sessions are dropped on launch (not one rewound to
    // its first message, which still holds that message for the composer).
    window.ou.getConversations().then((list) =>
      setConvos(list.filter((c) => c.kind === "agent" && (c.turns.length > 0 || c.named || c.pinned || c.draft)).map((c) => ({ ...c, turns: settleRunning(c.turns) }))),
    );
  }, []);

  // Load the model list, retrying with backoff (2 s doubling to 60 s) until the API answers. The cached
  // list stays on screen meanwhile. After that it is refreshed every 10 minutes, and when the window comes
  // back into focus (at most once a minute), so a model launched while the app is open shows up without a
  // relaunch: on 2026-11-20 an app open since two days earlier never showed the new Inkling 2 Mini.
  useEffect(() => {
    let stopped = false;
    let fresh = false;
    let loading = false;
    let lastLoad = 0;
    let delay = 2000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    cachedModels().then((list) => !stopped && !fresh && list.length > 0 && setModels(list));
    const schedule = (ms: number) => {
      clearTimeout(timer);
      timer = setTimeout(load, ms);
    };
    const load = () => {
      if (loading) return;
      loading = true;
      fetchModels()
        .then((list) => {
          if (stopped) return;
          fresh = true;
          lastLoad = Date.now();
          delay = 2000;
          // Same list: keep the old array so nothing re-renders.
          setModels((prev) => (JSON.stringify(prev) === JSON.stringify(list) ? prev : list));
          saveModels(list);
          schedule(MODELS_REFRESH_MS);
        })
        .catch(() => {
          if (stopped) return;
          schedule(delay);
          delay = Math.min(delay * 2, 60000);
        })
        .finally(() => {
          loading = false;
        });
    };
    const onFocus = () => {
      if (fresh && Date.now() - lastLoad > 60_000) load();
    };
    window.addEventListener("focus", onFocus);
    load();
    return () => {
      stopped = true;
      clearTimeout(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, []);

  // Empty chats the user did not pick a model for move to the default (topModel), e.g. ones opened on
  // GLM while it was #1. Chats with messages or a chosen model keep theirs.
  useEffect(() => {
    if (!models.length) return;
    const top = topModel(models);
    setConvos((list) => {
      if (!list.some((c) => c.turns.length === 0 && !c.modelPicked && c.model !== top)) return list;
      const next = list.map((c) => (c.turns.length === 0 && !c.modelPicked ? { ...c, model: top } : c));
      persist(next);
      return next;
    });
  }, [models]);

  // The balance keeps its last known value when a check fails, and a failed check retries (2, 4, 8, 16, 32 s,
  // then every 60 s) until one succeeds. Until 0.1.53 it gave up after about two minutes and only checked again
  // when an agent run finished, so an app opened at login before the network was up showed "–" for hours. A
  // newer refresh replaces an older one's retries. The last balance is saved (per key) and shown at launch.
  const creditRun = useRef(0);
  const creditFresh = useRef(false); // a check succeeded since the key was set (the saved value is older)
  const creditCheckedAt = useRef(0);
  const creditRetrying = useRef(false); // a failed check is waiting to retry
  const refreshCredit = useCallback(() => {
    if (!key) return;
    const run = ++creditRun.current;
    let delay = 2000;
    const load = () =>
      balance().then((b) => {
        if (run !== creditRun.current) return;
        if (b !== null) {
          creditRetrying.current = false;
          creditFresh.current = true;
          creditCheckedAt.current = Date.now();
          setCredit(b.usd);
          setPromo(b.promo);
          saveBalance(b);
        } else {
          creditRetrying.current = true;
          setTimeout(load, delay);
          delay = Math.min(delay * 2, 60000);
        }
      });
    load();
  }, [key]);
  useEffect(() => {
    creditFresh.current = false;
    setCredit(null);
    if (!key) return;
    cachedBalance().then((b) => {
      if (b && !creditFresh.current) {
        setCredit(b.usd);
        setPromo(b.promo);
      }
    });
    refreshCredit();
  }, [key, refreshCredit]);
  // Check again when the window comes back to the front or the network returns (at most every 30 s).
  useEffect(() => {
    const again = () => {
      if (!creditRetrying.current && Date.now() - creditCheckedAt.current > 30000) refreshCredit();
    };
    window.addEventListener("focus", again);
    window.addEventListener("online", refreshCredit);
    return () => {
      window.removeEventListener("focus", again);
      window.removeEventListener("online", refreshCredit);
    };
  }, [refreshCredit]);

  const persist = (next: Conversation[]) => window.ou.setConversations(next);
  const update = useCallback(
    (id: string, fn: (c: Conversation) => Conversation) =>
      setConvos((list) => {
        const next = list.map((c) => (c.id === id ? fn(c) : c));
        persist(next);
        return next;
      }),
    [],
  );
  const runs = useAgentRuns(update, refreshCredit, convos);
  // While a run spends, the balance follows it every minute; otherwise it is checked every five minutes.
  const runsBusy = useRef(0);
  runsBusy.current = runs.busy.size;
  useEffect(() => {
    const t = setInterval(() => {
      const age = Date.now() - creditCheckedAt.current;
      if (!creditRetrying.current && age > (runsBusy.current > 0 ? 60000 : 300000)) refreshCredit();
    }, 30000);
    return () => clearInterval(t);
  }, [refreshCredit]);

  // Every conversation is the agent: it chats, and it can work on files from its folder.
  const create = async (pick: boolean) => {
    const empty = convos.find((c) => c.turns.length === 0 && !c.named && !c.draft && !pick);
    if (empty) {
      setActiveId(empty.id);
      return;
    }
    const folder = pick ? await window.ou.pickFolder() : await window.ou.defaultFolder();
    if (!folder) return;
    const convo: Conversation = {
      id: uid(),
      kind: "agent",
      title: pick ? folderName(folder) : DEFAULT_TITLE,
      model: topModel(models),
      folder,
      turns: [],
      updated: Date.now(),
    };
    setConvos((list) => {
      const next = [convo, ...list];
      persist(next);
      return next;
    });
    setActiveId(convo.id);
  };
  // A new conversation with the first `upTo` turns of `from`, in the same folder and on the same model.
  // "Edit in a branch" also passes the user's message, which lands in the composer to change and send.
  const branch = (from: Conversation, upTo: number, draft?: string) => {
    const convo: Conversation = {
      id: uid(),
      kind: "agent",
      title: `${from.title} (branch)`,
      named: true,
      model: from.model,
      modelPicked: true,
      folder: from.folder,
      turns: structuredClone(from.turns.slice(0, upTo)),
      branchedFrom: { id: from.id, title: from.title },
      draft,
      updated: Date.now(),
    };
    setConvos((list) => {
      const next = [convo, ...list];
      persist(next);
      return next;
    });
    setActiveId(convo.id);
  };
  const remove = (id: string) => {
    runs.stop(id); // a deleted conversation's task stops too
    setConvos((list) => {
      const next = list.filter((c) => c.id !== id);
      persist(next);
      if (activeId === id) setActiveId(null);
      return next;
    });
  };

  if (key === undefined) return <div className="h-full bg-ink" />;
  if (!key) return <KeySetup onKey={(k) => window.ou.setKey(k).then(() => setKey(k))} />;

  const active = convos.find((c) => c.id === activeId) ?? null;
  const sorted = [...convos].sort((a, b) => b.updated - a.updated);
  const pinned = sorted.filter((c) => c.pinned);
  const recent = sorted.filter((c) => !c.pinned);
  const togglePin = (id: string) => update(id, (c) => ({ ...c, pinned: !c.pinned || undefined }));
  const row = (c: Conversation) => (
            <div
              key={c.id}
              onClick={() => setActiveId(c.id)}
              className={`group relative flex cursor-default items-center gap-2 rounded-lg px-2.5 py-2 transition-colors ${
                c.id === activeId ? "bg-tint/[0.09]" : "hover:bg-tint/[0.045]"
              }`}
            >
              <div className="min-w-0 flex-1" onDoubleClick={() => setRenaming(c.id)}>
                {renaming === c.id ? (
                  <TitleInput
                    value={c.title}
                    onDone={(t) => {
                      setRenaming(null);
                      if (t) update(c.id, (x) => ({ ...x, title: t, named: true }));
                    }}
                  />
                ) : (
                  <p className={`truncate text-[13px] ${c.id === activeId ? "text-fg" : "text-fg-2"}`}>{c.title}</p>
                )}
                <p className="mt-0.5 truncate text-[11px] text-fg-3">
                  {folderName(c.folder)} · {ago(c.updated)}
                </p>
              </div>
              {runs.busy.has(c.id) && (
                <span title="Working" className="shrink-0 text-fg-3 group-hover:hidden">
                  <Spinner className="h-3.5 w-3.5" />
                </span>
              )}
              <div className="hidden shrink-0 items-center group-hover:flex">
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    togglePin(c.id);
                  }}
                  title={c.pinned ? "Unpin" : "Pin"}
                  className={`rounded-md p-1 hover:bg-tint/[0.08] hover:text-fg ${c.pinned ? "text-fg" : "text-fg-3"}`}
                >
                  <Pin className="h-3.5 w-3.5" />
                </button>
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    setRenaming(c.id);
                  }}
                  title="Rename"
                  className="rounded-md p-1 text-fg-3 hover:bg-tint/[0.08] hover:text-fg"
                >
                  <Pencil className="h-3.5 w-3.5" />
                </button>
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    remove(c.id);
                  }}
                  title="Delete conversation"
                  className="rounded-md p-1 text-fg-3 hover:bg-tint/[0.08] hover:text-bad"
                >
                  <Trash className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>);
  return (
    <div className="flex h-full text-fg">
      {sidebar && (
      <aside style={{ width }} className="relative flex shrink-0 flex-col border-r border-tint/[0.06] bg-ink-2">
        <div className={`drag flex h-[52px] shrink-0 items-center pr-2 ${WIN ? "pl-3" : "pl-[84px]"}`}>
          <img src={logo} alt="" className="h-[18px] w-[18px] rounded-[5px]" />
          <span className="ml-2 min-w-0 flex-1 truncate text-[13px] font-semibold tracking-tight">OpenUncensored</span>
          <button onClick={() => setSidebar(false)} title={`Hide sidebar (${MOD}\\)`} className="no-drag rounded-md p-1.5 text-fg-3 hover:bg-tint/[0.07] hover:text-fg">
            <Sidebar className="h-4 w-4" />
          </button>
        </div>
        <div className="flex gap-1.5 px-3 pb-3">
          <button
            onClick={() => create(false)}
            className="no-drag flex flex-1 items-center gap-2 rounded-lg bg-tint/[0.07] px-3 py-2 text-[13px] font-medium text-fg transition-colors hover:bg-tint/[0.11]"
          >
            <Plus className="h-4 w-4" /> New conversation
          </button>
          <button
            onClick={() => create(true)}
            title="Open a project folder"
            className="no-drag flex w-9 items-center justify-center rounded-lg text-fg-2 transition-colors hover:bg-tint/[0.07] hover:text-fg"
          >
            <Folder className="h-4 w-4" />
          </button>
        </div>
        <nav className="flex-1 overflow-y-auto px-2 pb-2">
          {pinned.length > 0 && <p className="px-2.5 pb-1.5 pt-1 text-[10.5px] font-medium uppercase tracking-wider text-fg-3">Pinned</p>}
          {pinned.map(row)}
          {recent.length > 0 && (
            <p className={`px-2.5 pb-1.5 text-[10.5px] font-medium uppercase tracking-wider text-fg-3 ${pinned.length ? "pt-4" : "pt-1"}`}>Recent</p>
          )}
          {recent.map(row)}
        </nav>
        {appUpdate.status === "ready" && (
          <button
            onClick={() => window.ou.installUpdate()}
            title={`Version ${appUpdate.version} is ready`}
            className="mx-3 -mb-1 mt-3 flex items-center gap-2 rounded-xl bg-tint/[0.07] px-3 py-2.5 text-left text-[13px] font-medium text-fg transition-colors hover:bg-tint/[0.11]"
          >
            <span className="flex-1">Relaunch to update</span>
            <ArrowUp className="h-3.5 w-3.5 rotate-90 text-fg-2" />
          </button>
        )}
        <button
          onClick={() => setFeedback(true)}
          className="mx-3 -mb-1 mt-2 flex items-center gap-2.5 rounded-xl px-3 py-2 text-left text-[13px] text-fg-2 transition-colors hover:bg-tint/[0.05] hover:text-fg"
        >
          <Chat className="h-4 w-4 text-fg-3" />
          <span className="flex-1">Submit feedback</span>
        </button>
        <button
          onClick={() => setSettings(true)}
          className="m-3 flex items-center gap-3 rounded-xl border border-tint/[0.07] bg-tint/[0.025] px-3 py-2.5 text-left transition-colors hover:bg-tint/[0.05]"
        >
          <div className="min-w-0 flex-1">
            <p className="text-[11px] text-fg-3">Balance</p>
            <p className="text-[14px] font-medium tabular-nums">{typeof credit === "number" ? `$${credit.toFixed(2)}` : "–"}</p>
          </div>
          <Gear className="h-4 w-4 text-fg-3" />
        </button>
        <div onMouseDown={startResize} title="Drag to resize" className="absolute -right-1 top-0 z-10 h-full w-2 cursor-col-resize hover:bg-tint/[0.06]" />
      </aside>
      )}

      <main className="flex min-w-0 flex-1 flex-col bg-ink">
        {active ? (
          <AgentView
            key={active.id}
            convo={active}
            models={models}
            runs={runs}
            update={update}
            onSpent={refreshCredit}
            onBranch={(upTo, draft) => branch(active, upTo, draft)}
            onOpen={(id) => convos.some((c) => c.id === id) && setActiveId(id)}
            bar={<SidebarToggle open={sidebar} onOpen={() => setSidebar(true)} />}
          />
        ) : (
          <Home onNew={create} bar={<SidebarToggle open={sidebar} onOpen={() => setSidebar(true)} />} />
        )}
      </main>

      {settings && (
        <Settings
          apiKey={key}
          credit={credit}
          promo={promo}
          onKey={setKey}
          onClose={() => setSettings(false)}
          onRefresh={refreshCredit}
          onSignOut={() => window.ou.setKey(null).then(() => setKey(null))}
        />
      )}
      {feedback && <Feedback model={active?.model} onClose={() => setFeedback(false)} />}
    </div>
  );
}

// "Submit feedback" (sidebar): a message to the team, sent with the account, app version, OS and model.
function Feedback({ model, onClose }: { model?: string; onClose: () => void }) {
  const [kind, setKind] = useState<string>("bug");
  const [message, setMessage] = useState("");
  const [contact, setContact] = useState("");
  const [state, setState] = useState<"idle" | "sending" | "sent">("idle");
  const [error, setError] = useState("");
  const submit = useCallback(async () => {
    if (!message.trim() || state === "sending") return;
    setState("sending");
    setError("");
    const r = await sendFeedback({ message: message.trim(), category: kind, contact: contact.trim(), model });
    if (r.ok) setState("sent");
    else {
      setState("idle");
      setError(r.error);
    }
  }, [message, kind, contact, model, state]);
  useEffect(() => {
    const keys = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void submit();
    };
    window.addEventListener("keydown", keys);
    return () => window.removeEventListener("keydown", keys);
  }, [onClose, submit]);
  return (
    <div className="fixed inset-0 z-30 flex items-center justify-center bg-scrim backdrop-blur-[2px]" onClick={onClose}>
      <div className="w-full max-w-[460px] rounded-2xl border border-tint/10 bg-panel p-6 shadow-2xl" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between">
          <h2 className="text-[16px] font-semibold">Submit feedback</h2>
          <button onClick={onClose} className="rounded-md p-1 text-fg-3 hover:bg-tint/[0.07] hover:text-fg">
            <X className="h-4 w-4" />
          </button>
        </div>
        {state === "sent" ? (
          <div className="mt-6 text-center">
            <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-full bg-tint/[0.06]">
              <Check className="h-5 w-5 text-ok" />
            </div>
            <p className="mt-3 text-[14px] font-medium">Thanks, we got it.</p>
            <p className="mt-1 text-[12.5px] text-fg-3">A person on the team reads every message.</p>
            <button onClick={onClose} className="mt-5 rounded-xl bg-fg px-4 py-2 text-[13px] font-medium text-ink hover:opacity-90">
              Close
            </button>
          </div>
        ) : (
          <>
            <div className="mt-4 flex flex-wrap gap-1.5">
              {FEEDBACK_KINDS.map((k) => (
                <button
                  key={k.id}
                  onClick={() => setKind(k.id)}
                  className={`rounded-full border px-3 py-1 text-[12px] transition-colors ${
                    kind === k.id ? "border-tint/25 bg-tint/[0.1] text-fg" : "border-tint/[0.08] text-fg-3 hover:text-fg-2"
                  }`}
                >
                  {k.label}
                </button>
              ))}
            </div>
            <textarea
              autoFocus
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              maxLength={5000}
              rows={6}
              placeholder={
                kind === "bug"
                  ? "What happened, and what did you expect?"
                  : kind === "model_request"
                    ? "Which model should we add?"
                    : "What should we add or change?"
              }
              className="mt-3 w-full resize-none rounded-xl border border-tint/[0.08] bg-tint/[0.03] px-3 py-2.5 text-[13.5px] leading-relaxed outline-none placeholder:text-fg-3 focus:border-focus"
            />
            <input
              value={contact}
              onChange={(e) => setContact(e.target.value)}
              placeholder="Your email, if you want a reply (optional)"
              className="mt-2 w-full rounded-xl border border-tint/[0.08] bg-tint/[0.03] px-3 py-2 text-[13px] outline-none placeholder:text-fg-3 focus:border-focus"
            />
            {error && <p className="mt-2 text-[12px] text-bad">{error}</p>}
            <div className="mt-4 flex justify-end">
              <button
                onClick={() => void submit()}
                disabled={!message.trim() || state === "sending"}
                className="flex shrink-0 items-center gap-2 rounded-xl bg-fg px-4 py-2 text-[13px] font-medium text-ink transition-opacity hover:opacity-90 disabled:opacity-40"
              >
                {state === "sending" && <Spinner />}
                Send
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

// The Share button in a conversation's header: share this conversation (a public read-only link) or
// share the app itself (the macOS share sheet, or a copied link on Windows).
function ShareButton({ convo, onConversation }: { convo: Conversation; onConversation: () => void }) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const shareApp = async (how: "sheet" | "copy") => {
    if ((await window.ou.shareApp(how)) === "copied") {
      setCopied(true);
      setTimeout(() => {
        setCopied(false);
        setOpen(false);
      }, 1600);
    } else setOpen(false);
  };
  const item = "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[12.5px] transition-colors hover:bg-tint/[0.06] disabled:opacity-40 disabled:hover:bg-transparent";
  return (
    <div className="no-drag relative">
      <button
        onClick={() => setOpen((o) => !o)}
        title="Share"
        className="flex items-center gap-1.5 rounded-md bg-orange px-2.5 py-1 text-white transition-colors hover:bg-orange-2"
      >
        <Share className="h-3.5 w-3.5" />
        Share
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-20" onClick={() => setOpen(false)} />
          <div className="absolute right-0 top-full z-30 mt-1.5 w-[248px] rounded-xl border border-tint/10 bg-panel p-1.5 shadow-2xl">
            <button
              className={item}
              disabled={convo.turns.length === 0}
              onClick={() => {
                setOpen(false);
                onConversation();
              }}
            >
              <Chat className="h-4 w-4 shrink-0 text-fg-3" />
              <span>
                Share this conversation
                <span className="block text-[11px] text-fg-3">{convo.shared ? "Your public link" : "Get a read-only link"}</span>
              </span>
            </button>
            <div className="mx-2.5 my-1.5 border-t border-tint/[0.06]" />
            <p className="px-2.5 pb-1 pt-0.5 text-[10.5px] font-medium uppercase tracking-[0.08em] text-fg-3">Share the app</p>
            {!WIN && (
              <button className={item} onClick={() => void shareApp("sheet")}>
                <Share className="h-4 w-4 shrink-0 text-fg-3" />
                <span>
                  Share OpenUncensored
                  <span className="block text-[11px] text-fg-3">Messages, Mail, AirDrop and more</span>
                </span>
              </button>
            )}
            <button className={item} onClick={() => void shareApp("copy")}>
              {copied ? <Check className="h-4 w-4 shrink-0 text-ok" /> : <Link className="h-4 w-4 shrink-0 text-fg-3" />}
              <span>
                {copied ? "Link copied" : "Copy link"}
                <span className="block text-[11px] text-fg-3">{copied ? "Paste it anywhere" : "openuncensored.com"}</span>
              </span>
            </button>
          </div>
        </>
      )}
    </div>
  );
}

function ShareDialog({ convo, update, onClose }: { convo: Conversation; update: Update; onClose: () => void }) {
  const [state, setState] = useState<"idle" | "working">("idle");
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const shared = convo.shared;
  const newer = shared ? convo.turns.length - shared.turns : 0;
  useEffect(() => {
    const keys = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", keys);
    return () => window.removeEventListener("keydown", keys);
  }, [onClose]);
  const copy = async (url: string) => {
    if (await window.ou.copyText(url)) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    }
  };
  const run = async (fn: () => Promise<void>) => {
    if (state === "working") return;
    setState("working");
    setError("");
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
    setState("idle");
  };
  // A new link replaces the old one (so it also takes in messages sent since), and is copied at once.
  const publish = () =>
    run(async () => {
      const link = await createShare(convo);
      if (shared) await deleteShare(shared.id).catch(() => {});
      update(convo.id, (c) => ({ ...c, shared: { ...link, turns: c.turns.length } }));
      void window.ou.logShare("conversation");
      await copy(link.url);
    });
  const unpublish = () =>
    run(async () => {
      if (shared) await deleteShare(shared.id);
      update(convo.id, (c) => ({ ...c, shared: undefined }));
    });
  return (
    <div className="fixed inset-0 z-30 flex items-center justify-center bg-scrim backdrop-blur-[2px]" onClick={onClose}>
      <div className="w-full max-w-[460px] rounded-2xl border border-tint/10 bg-panel p-6 shadow-2xl" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between">
          <h2 className="text-[16px] font-semibold">Share this conversation</h2>
          <button onClick={onClose} className="rounded-md p-1 text-fg-3 hover:bg-tint/[0.07] hover:text-fg">
            <X className="h-4 w-4" />
          </button>
        </div>
        <p className="mt-2 text-[12.5px] leading-relaxed text-fg-3">
          Anyone with the link can read your messages and the replies, as text. Commands, files, images and the model&apos;s
          reasoning stay on this computer.
        </p>
        {shared ? (
          <>
            <div className="mt-4 flex items-center gap-2 rounded-xl border border-tint/[0.08] bg-tint/[0.03] py-1.5 pl-3 pr-1.5">
              <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-fg-2">{shared.url}</span>
              <button onClick={() => void copy(shared.url)} className="flex shrink-0 items-center gap-1.5 rounded-lg bg-fg px-3 py-1.5 text-[12px] font-medium text-ink hover:opacity-90">
                {copied && <Check className="h-3.5 w-3.5" />}
                {copied ? "Copied" : "Copy"}
              </button>
            </div>
            {newer > 0 && <p className="mt-2 text-[12px] text-fg-3">{newer} new {newer === 1 ? "message is" : "messages are"} not in the link yet.</p>}
            <div className="mt-4 flex flex-wrap items-center gap-2">
              <button onClick={() => void window.ou.openUrl(shared.url)} className="rounded-xl border border-tint/[0.1] px-3 py-1.5 text-[12.5px] text-fg-2 hover:text-fg">
                Open
              </button>
              {newer > 0 && (
                <button onClick={() => void publish()} className="rounded-xl border border-tint/[0.1] px-3 py-1.5 text-[12.5px] text-fg-2 hover:text-fg">
                  Update link
                </button>
              )}
              <button onClick={() => void unpublish()} className="ml-auto rounded-xl px-3 py-1.5 text-[12.5px] text-bad hover:bg-tint/[0.05]">
                Delete link
              </button>
            </div>
          </>
        ) : (
          <div className="mt-5 flex justify-end">
            <button
              onClick={() => void publish()}
              disabled={state === "working"}
              className="flex items-center gap-2 rounded-xl bg-fg px-4 py-2 text-[13px] font-medium text-ink transition-opacity hover:opacity-90 disabled:opacity-40"
            >
              {state === "working" && <Spinner />}
              Create link
            </button>
          </div>
        )}
        {state === "working" && shared && <p className="mt-3 flex items-center gap-2 text-[12px] text-fg-3"><Spinner /> Working…</p>}
        {error && <p className="mt-3 text-[12px] text-bad">{error}</p>}
      </div>
    </div>
  );
}

// Shown in the top bar when the sidebar is hidden: room for the window buttons, then a toggle.
function SidebarToggle({ open, onOpen }: { open: boolean; onOpen: () => void }) {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    window.ou.getUpdate().then((u) => setReady(u.status === "ready"));
    return window.ou.onUpdate((u) => setReady(u.status === "ready"));
  }, []);
  if (open) return null;
  return (
    <>
      <button onClick={onOpen} title={`Show sidebar (${MOD}\\)`} className={`no-drag rounded-md p-1.5 text-fg-3 hover:bg-tint/[0.07] hover:text-fg ${WIN ? "ml-1" : "ml-[72px]"}`}>
        <Sidebar className="h-4 w-4" />
      </button>
      {ready && (
        <button
          onClick={() => window.ou.installUpdate()}
          className="no-drag ml-1 shrink-0 rounded-full bg-tint/[0.08] px-2.5 py-1 text-[11.5px] font-medium text-fg hover:bg-tint/[0.13]"
        >
          Relaunch to update
        </button>
      )}
    </>
  );
}

function TitleInput({ value, onDone }: { value: string; onDone: (t: string | null) => void }) {
  const [text, setText] = useState(value);
  return (
    <input
      autoFocus
      value={text}
      onFocus={(e) => e.target.select()}
      onChange={(e) => setText(e.target.value)}
      onClick={(e) => e.stopPropagation()}
      onBlur={() => onDone(text.trim() || null)}
      onKeyDown={(e) => {
        if (e.key === "Enter") onDone(text.trim() || null);
        if (e.key === "Escape") onDone(null);
      }}
      className="no-drag w-full rounded-md border border-tint/20 bg-ink px-1.5 py-0.5 text-[13px] text-fg outline-none"
    />
  );
}

function Home({ onNew, bar }: { onNew: (pick: boolean) => void; bar: React.ReactNode }) {
  return (
    <>
      <div className="drag flex h-[52px] shrink-0 items-center">{bar}</div>
      <div className="flex flex-1 flex-col items-center justify-center px-8 pb-16 text-center">
        <img src={logo} alt="" className="h-12 w-12 rounded-xl" />
        <h1 className="mt-5 text-[26px] font-semibold tracking-tight">What are we doing today?</h1>
        <p className="mt-2 max-w-sm text-[13.5px] leading-relaxed text-fg-2">
          Ask anything, generate and edit images, or open a project and let the agent read, write and run code for you.
        </p>
        <div className="mt-7 flex gap-2.5">
          <button onClick={() => onNew(false)} className="flex items-center gap-2 rounded-lg bg-fg px-4 py-2.5 text-[13px] font-medium text-ink transition-colors hover:bg-tint">
            <Plus className="h-4 w-4" /> New conversation
          </button>
          <button onClick={() => onNew(true)} className="flex items-center gap-2 rounded-lg border border-tint/10 px-4 py-2.5 text-[13px] text-fg transition-colors hover:bg-tint/[0.05]">
            <Folder className="h-4 w-4" /> Open project
          </button>
        </div>
      </div>
    </>
  );
}

function Composer({
  busy,
  draft,
  setDraft,
  onSend,
  onStop,
  picker,
  note,
}: {
  busy: boolean;
  draft: string;
  setDraft: (s: string) => void;
  onSend: (text: string) => void;
  onStop: () => void;
  picker: React.ReactNode;
  note?: React.ReactNode; // one line above the message box (the model-switch note)
}) {
  const box = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const t = box.current;
    if (!t) return;
    t.style.height = "0px";
    t.style.height = `${Math.min(t.scrollHeight, 220)}px`;
  }, [draft]);
  // A message put back to edit (Rewind, "Edit in a branch") opens with the caret after its text.
  useEffect(() => {
    const t = box.current;
    t?.focus();
    t?.setSelectionRange(t.value.length, t.value.length);
  }, []);
  // Attachments (pasted, dropped or added with +): images show as thumbnails, other files as chips. They
  // are sent after the text as <image_attached> / <file_attached> paths, never typed into the message.
  // A path the model would type back wrong (macOS screenshot names have U+202F before "PM") is attached
  // as a plain-named copy (from: the file it came from, so the same file is not attached twice).
  const [attached, setAttached] = useState<(Attachment & { src: string; from: string })[]>([]);
  const addPaths = async (paths: string[]) => {
    const loaded = await Promise.all(
      [...new Set(paths)].map(async (from) => {
        const file = (await window.ou.plainPath(from).catch(() => from)) || from;
        const src = isShownImage(file) ? ((await window.ou.readImage(file)) ?? "") : "";
        return { file, from, image: Boolean(src), src };
      }),
    );
    setAttached((prev) => [...prev, ...loaded.filter((a) => !prev.some((p) => p.from === a.from || p.file === a.file))]);
    box.current?.focus();
  };
  // A draft that carries attachments ("Edit in a branch", Rewind) shows them as thumbnails and chips again.
  useEffect(() => {
    const { text, attachments } = splitAttachments(draft);
    if (!attachments.length) return;
    setDraft(text);
    void addPaths(attachments.map((a) => a.file));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // Dropped or pasted files are attached from where they are on disk. An image with no file behind it (a
  // screenshot, an image dragged out of a web page), or in a format the app cannot show, is saved to the
  // temp folder as PNG, JPEG or WebP first.
  // Any other file without a path (dragged out of a browser, an email or a zip) is saved there under its
  // own name; an image the app cannot convert is attached as a plain file. Nothing is dropped silently.
  const [dropNote, setDropNote] = useState<string | null>(null);
  const addFiles = async (files: File[]) => {
    const paths: string[] = [];
    const failed: string[] = [];
    for (const f of files) {
      // A file in a system temp folder (a screenshot dragged from the macOS thumbnail lives in
      // TemporaryItems/NSIRD_screencaptureui_...) is readable by the app thanks to the drag, but not by
      // the agent, and macOS deletes it soon after. Such files are copied in, like files with no path.
      const found = window.ou.pathForFile(f);
      const where = found && !isEphemeralPath(found) ? found : "";
      const image = f.type.startsWith("image/");
      if (where && (!image || isShownImage(where))) {
        paths.push(where);
        continue;
      }
      const bytes = await f.arrayBuffer().catch(() => null);
      const saved = bytes
        ? found && !where
          ? await window.ou.saveFile(bytes, f.name || baseName(found)) // a temp file: same name, same format
          : (image ? await window.ou.pasteImage(bytes, f.type) : null) ?? (where || (await window.ou.saveFile(bytes, f.name || "file")))
        : where || null;
      if (saved) paths.push(saved);
      else failed.push(f.name || "a file");
    }
    if (paths.length) await addPaths(paths);
    setDropNote(failed.length ? `Could not attach ${failed.join(", ")} (over 100 MB or unreadable).` : null);
  };
  const onPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const blobs = [...e.clipboardData.items]
      .filter((i) => i.kind === "file" && i.type.startsWith("image/"))
      .map((i) => i.getAsFile())
      .filter((f): f is File => Boolean(f));
    // Copied text often comes with a picture of itself (Word, web pages): that pastes as text. An image
    // file copied in Finder also brings its name as text, but it is a real file, so it is attached.
    const onDisk = blobs.some((b) => window.ou.pathForFile(b));
    if (!blobs.length || (e.clipboardData.getData("text/plain") && !onDisk)) return;
    e.preventDefault();
    void addFiles(blobs);
  };
  // Drag and drop anywhere in the window while a conversation is open.
  const [dragging, setDragging] = useState(false);
  useEffect(() => {
    let depth = 0;
    const hasFiles = (e: DragEvent) => Boolean(e.dataTransfer?.types.includes("Files"));
    const enter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      depth++;
      setDragging(true);
    };
    const leave = (e: DragEvent) => {
      if (!hasFiles(e) || --depth > 0) return;
      depth = 0;
      setDragging(false);
    };
    const drop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      setDragging(false);
      void addFiles([...(e.dataTransfer?.files ?? [])]);
    };
    // Without this the page may refuse the drop for some sources and the drop event never fires.
    const over = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    };
    window.addEventListener("dragenter", enter);
    window.addEventListener("dragover", over);
    window.addEventListener("dragleave", leave);
    window.addEventListener("drop", drop);
    return () => {
      window.removeEventListener("dragover", over);
      window.removeEventListener("dragenter", enter);
      window.removeEventListener("dragleave", leave);
      window.removeEventListener("drop", drop);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const send = () => {
    const t = draft.trim();
    if ((!t && !attached.length) || busy) return;
    setDraft("");
    setAttached([]);
    onSend(withAttachments(t, attached));
  };
  const attach = async () => {
    const paths = await window.ou.pickFiles();
    if (paths.length) await addPaths(paths);
  };
  return (
    <div className="px-6 pb-4 pt-2">
      <div className="mx-auto max-w-[760px]">
        {note && (
          <p data-note="model-switch" className="mb-2 flex items-start gap-1.5 px-1 text-[12px] leading-snug text-fg-3">
            <Clock className="mt-px h-3.5 w-3.5 shrink-0" />
            <span>{note}</span>
          </p>
        )}
        <div
          className={`rounded-[16px] border transition-colors ${dragging ? "border-tint/40 bg-field-drop" : "border-field-line bg-ink-4 focus-within:border-field-focus"}`}
        >
        {dragging && <div className="px-4 pt-3 text-[13px] text-fg-2">Drop images or files to attach them</div>}
        {dropNote && !dragging && <div className="px-4 pt-3 text-[12.5px] text-bad">{dropNote}</div>}
        {attached.length > 0 && (
          <div className="flex flex-wrap items-center gap-2.5 px-3 pb-1 pt-3">
            {attached.map((a) => (
              <div key={a.file} className="relative">
                {a.image ? (
                  <button onClick={() => window.ou.openImage(a.file)} title={a.file} className="block overflow-hidden rounded-lg border border-tint/10 hover:border-tint/25">
                    <img src={a.src} alt="" className="block h-16 w-16 object-cover" />
                  </button>
                ) : (
                  <FileChip file={a.file} />
                )}
                <button
                  onClick={() => setAttached((prev) => prev.filter((p) => p.file !== a.file))}
                  title="Remove"
                  className="absolute -right-1.5 -top-1.5 flex h-5 w-5 items-center justify-center rounded-full border border-tint/20 bg-ink-2 text-fg-2 transition-colors hover:text-fg"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            ))}
          </div>
        )}
        <div className="flex items-end gap-1 py-[3px] pl-1.5 pr-1.5">
          <button
            onClick={attach}
            title="Attach files or images (you can also paste or drop them)"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-fg transition-colors hover:bg-tint/[0.08]"
          >
            <Plus className="h-4 w-4" />
          </button>
          <textarea
            ref={box}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onPaste={onPaste}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                send();
              }
            }}
            rows={1}
            placeholder="Ask anything, or describe a task"
            className="block max-h-[220px] min-h-[32px] flex-1 resize-none bg-transparent py-[6px] text-[14.5px] leading-[20px] text-fg outline-none placeholder:text-fg-3"
          />
          {busy ? (
            <button onClick={onStop} title="Stop" className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-tint/10 text-fg transition-colors hover:bg-tint/20">
              <Square className="h-6 w-6" />
            </button>
          ) : (
            <button
              onClick={send}
              disabled={!draft.trim() && !attached.length}
              title="Send (↵)"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-orange text-white transition-colors hover:bg-orange-2 disabled:bg-transparent disabled:text-fg-3"
            >
              <ArrowUp className="h-4 w-4" />
            </button>
          )}
        </div>
        </div>
        <div className="mt-2 flex items-center justify-end gap-4 pr-1 text-[13px]">
          {picker}
          <span className="text-fg" title="The agent can read, edit and run anything your account can">
            Full access
          </span>
          {busy && <Spinner className="h-3.5 w-3.5 text-fg-3" />}
        </div>
      </div>
    </div>
  );
}

// Keeps a conversation scrolled to its very end while the reader is there.
//
// Why (Dhruv, 2026-12-10: "when I open a previous session, it auto-scrolls to somewhere above the end, not to the very
// bottom"): this used to be one smooth scrollTo(scrollHeight) after the first render. At that moment every picture
// (LocalImage reads it over IPC after the render) is still a 200 px spinner box, and an <img> is 0 px tall until it
// decodes, so the end was measured on a page much shorter than the finished one. In scripts/scroll-open-test.cjs, 29
// pictures still loading put the end at 20,744 px of a 24,139 px page and the view stopped 3,395 px above it; real
// picture chats stopped 300 to 2,200 px short. The smooth animation could also stop early or not run at all.
//
// Now the first jump is instant, before the first paint, and a ResizeObserver puts the end back in view whenever the
// content or the box changes size (pictures and videos loading, a streaming reply, finished steps, the composer or the
// window resizing), as long as the reader is at the end. Only the reader lets go of the end: a wheel, scroll keys,
// touch or a drag (scrollbar, text selection) that moves the view up, or a click on a button in the conversation (an
// opened "Thought:" or command stays where it was clicked). Scrolling back down to the end holds it again, and a new
// message (sent, or Undo after a Rewind) goes back to the end. Any other move off the end is layout, not the reader
// (the browser's scroll anchoring shifts the view when a picture above it changes size), so it is undone.
// Before, every agent event also smooth-scrolled to the end, pulling a reader who had scrolled up back down.
const AT_END_PX = 8;
const SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]);
function useStickToEnd(turnCount: number) {
  const ref = useRef<HTMLDivElement>(null);
  const stuck = useRef(true);
  const toEnd = useCallback(() => {
    const el = ref.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, []);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    toEnd();
    let lastTop = el.scrollTop;
    let inputAt = -Infinity; // the reader's last wheel, scroll key or touch
    let pressed = false; // a pointer is down on the conversation: a scrollbar drag or a text selection can scroll it
    const onScroll = () => {
      const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
      const reader = pressed || performance.now() - inputAt < 1000;
      if (reader && el.scrollTop < lastTop - 1 && gap > 1) stuck.current = false;
      else if (gap <= AT_END_PX) stuck.current = true;
      if (stuck.current && gap > 1) toEnd();
      lastTop = el.scrollTop;
    };
    const onInput = () => {
      inputAt = performance.now();
    };
    const onKey = (e: KeyboardEvent) => {
      if (SCROLL_KEYS.has(e.key) && !(e.target as HTMLElement | null)?.closest?.("input, textarea, select, [contenteditable]")) onInput();
    };
    const onPress = (e: PointerEvent) => {
      pressed = true;
      if ((e.target as HTMLElement | null)?.closest?.("button")) stuck.current = false;
    };
    const onRelease = () => {
      pressed = false;
    };
    const follow = new ResizeObserver(() => stuck.current && toEnd());
    follow.observe(el);
    if (el.firstElementChild) follow.observe(el.firstElementChild);
    el.addEventListener("scroll", onScroll, { passive: true });
    el.addEventListener("wheel", onInput, { passive: true });
    el.addEventListener("touchmove", onInput, { passive: true });
    el.addEventListener("pointerdown", onPress);
    window.addEventListener("pointerup", onRelease);
    window.addEventListener("pointercancel", onRelease);
    window.addEventListener("keydown", onKey);
    return () => {
      follow.disconnect();
      el.removeEventListener("scroll", onScroll);
      el.removeEventListener("wheel", onInput);
      el.removeEventListener("touchmove", onInput);
      el.removeEventListener("pointerdown", onPress);
      window.removeEventListener("pointerup", onRelease);
      window.removeEventListener("pointercancel", onRelease);
      window.removeEventListener("keydown", onKey);
    };
  }, [toEnd]);
  const prevCount = useRef(turnCount);
  useLayoutEffect(() => {
    if (turnCount > prevCount.current) {
      stuck.current = true;
      toEnd();
    }
    prevCount.current = turnCount;
  }, [turnCount, toEnd]);
  return ref;
}

type Update = (id: string, fn: (c: Conversation) => Conversation) => void;

// The reply and reasoning a run is streaming right now, per conversation (from the "live.*" events of the
// relay in electron/main.cjs). Shown until the agent reports the finished message, which replaces it. Kept
// out of the saved conversations and out of App's state: only the open conversation re-renders as it streams,
// at most every 40 ms.
type Live = { text: string; reasoning: string };
const NO_LIVE: Live = { text: "", reasoning: "" };
const liveText = (() => {
  const map = new Map<string, Live>();
  const subs = new Set<() => void>();
  let timer: number | undefined;
  const notify = () => {
    clearTimeout(timer);
    timer = undefined;
    subs.forEach((f) => f());
  };
  return {
    get: (convoId: string) => map.get(convoId) ?? NO_LIVE,
    subscribe(f: () => void) {
      subs.add(f);
      return () => void subs.delete(f);
    },
    // now: update the screen in the same render as the conversation change that goes with it (the finished
    // message appears exactly as its live copy goes), instead of on the next 40 ms tick.
    edit(convoId: string, fn: (l: Live) => Live, now = false) {
      const next = fn(map.get(convoId) ?? NO_LIVE);
      if (next.text || next.reasoning) map.set(convoId, next);
      else map.delete(convoId);
      if (now) notify();
      else timer ??= window.setTimeout(notify, 40);
    },
  };
})();

function useLive(convoId: string): Live {
  const [live, setLive] = useState(() => liveText.get(convoId));
  useEffect(() => {
    setLive(liveText.get(convoId));
    return liveText.subscribe(() => setLive(liveText.get(convoId)));
  }, [convoId]);
  return live;
}


// Agent runs belong to the app, not to the open conversation's view: a run keeps reporting into its own
// conversation while the user looks at another one (before 0.1.29 its events were dropped when the user
// switched away, so the transcript froze while the work went on), and Stop / busy survive switching.
type AgentRuns = {
  busy: Set<string>; // conversation ids with a run in progress
  send: (convo: Conversation, prompt: string) => Promise<void>;
  stop: (convoId: string) => void;
};

function useAgentRuns(update: Update, onSpent: () => void, convos: Conversation[]): AgentRuns {
  const [busy, setBusy] = useState<Set<string>>(() => new Set());
  const runOf = useRef(new Map<string, string>()); // runId -> conversation id
  const stopped = useRef(new Set<string>()); // runs the user pressed Stop on
  const convosRef = useRef(convos);
  convosRef.current = convos;

  const setRunning = useCallback((convoId: string, on: boolean) => {
    setBusy((prev) => {
      if (prev.has(convoId) === on) return prev;
      const next = new Set(prev);
      if (on) next.add(convoId);
      else next.delete(convoId);
      return next;
    });
  }, []);

  const finish = useCallback(
    (runId: string) => {
      const convoId = runOf.current.get(runId);
      runOf.current.delete(runId);
      stopped.current.delete(runId);
      if (convoId && ![...runOf.current.values()].includes(convoId)) setRunning(convoId, false);
      onSpent();
    },
    [onSpent, setRunning],
  );

  const upsert = useCallback(
    (convoId: string, item: AgentItem) =>
      update(convoId, (c) => {
        const turns = [...c.turns];
        const last = { ...turns[turns.length - 1] };
        const items = [...(last.items ?? [])];
        const at = items.findIndex((x) => x.id === item.id);
        if (at >= 0) items[at] = item;
        else items.push(item);
        last.items = items;
        turns[turns.length - 1] = last;
        return { ...c, turns, updated: Date.now() };
      }),
    [update],
  );

  // Text that was streaming when a run ended without finishing its message (Stop, a failure) stays in the
  // transcript as it was on screen.
  const keepLive = useCallback(
    (convoId: string) => {
      const { text } = liveText.get(convoId);
      if (text) upsert(convoId, { kind: "message", id: uid(), text });
      liveText.edit(convoId, () => NO_LIVE, true);
    },
    [upsert],
  );

  useEffect(
    () =>
      window.ou.onAgentEvent(({ runId, event }) => {
        const convoId = runOf.current.get(runId);
        if (!convoId) return;
        const put = (item: AgentItem) => upsert(convoId, item);
        // The same failure is often reported twice (as an item and as turn.failed): show it once.
        const putError = (text: string) =>
          update(convoId, (c) => {
            const last = c.turns[c.turns.length - 1];
            if (last?.items?.some((i) => i.kind === "error" && i.text === text)) return c;
            const turns = [...c.turns];
            turns[turns.length - 1] = { ...last, items: [...(last.items ?? []), { kind: "error", id: uid(), text }] };
            return { ...c, turns, updated: Date.now() };
          });
        const hasError = () => {
          const c = convosRef.current.find((x) => x.id === convoId);
          return Boolean(c?.turns[c.turns.length - 1]?.items?.some((i) => i.kind === "error"));
        };
        const type = event.type as string;
        const item = (event.item ?? {}) as Record<string, unknown>;
        if (type === "live.size") {
          // The conversation's size as the model reads it, for the note shown when the user switches model.
          const tokens = Math.max(0, Math.round(Number(event.tokens) || 0));
          if (tokens) update(convoId, (c) => (c.contextTokens === tokens ? c : { ...c, contextTokens: tokens }));
          return;
        }
        if (type.startsWith("live.")) {
          // After Stop, the text that was on screen is kept as it was (see stop): nothing more is added.
          if (stopped.current.has(runId)) return;
          const text = String(event.text ?? "");
          if (type === "live.reset") liveText.edit(convoId, () => NO_LIVE, true); // a new request (or a retry) starts
          else if (type === "live.text") liveText.edit(convoId, (l) => ({ ...l, text: l.text + text }));
          else if (type === "live.reasoning") liveText.edit(convoId, (l) => ({ ...l, reasoning: l.reasoning + text }));
          return;
        }
        if (type === "thread.started") {
          update(convoId, (c) => ({ ...c, threadId: event.thread_id as string }));
        } else if (type.startsWith("item.")) {
          const id = String(item.id);
          // The agent's finished item replaces its live copy in the same render.
          if (item.type === "agent_message") liveText.edit(convoId, (l) => ({ ...l, text: "" }), true);
          else if (item.type === "reasoning") liveText.edit(convoId, (l) => ({ ...l, reasoning: "" }), true);
          else if (item.type !== "error") liveText.edit(convoId, () => NO_LIVE, true);
          switch (item.type) {
            case "agent_message":
              put({ kind: "message", id, text: String(item.text ?? "") });
              break;
            case "reasoning":
              put({ kind: "reasoning", id, text: String(item.text ?? "") });
              break;
            case "command_execution":
              put({
                kind: "command",
                id,
                command: String(item.command ?? ""),
                output: String(item.aggregated_output ?? ""),
                exitCode: (item.exit_code as number | null) ?? null,
                running: type !== "item.completed",
              });
              break;
            case "file_change": {
              const changes = (item.changes as { path: string; kind: string }[]) ?? [];
              put({ kind: "file", id, summary: changes.map((c) => `${c.kind}\t${c.path}`).join("\n") });
              break;
            }
            case "mcp_tool_call": {
              // The web tool (electron/web-tool.cjs): searches and page reads, shown as steps like commands.
              if (item.tool === "web_search" || item.tool === "read_page") {
                const result = (item.result ?? {}) as { content?: { type: string; text?: string }[] };
                const text = (result.content ?? []).map((c) => c.text ?? "").join("\n");
                const failed = (item.error as { message?: string } | null)?.message ?? (item.status === "failed" ? text || "The web tool failed." : "");
                put({ id, ...webStep(String(item.tool), (item.arguments ?? {}) as { query?: string; url?: string }, text, type === "item.completed", failed) });
                break;
              }
              // The video tool (electron/video-tool.cjs): one clip animated from a picture.
              if (item.tool === "generate_video") {
                const args = (item.arguments ?? {}) as { prompt?: string; model?: string };
                const result = (item.result ?? {}) as { content?: { type: string; text?: string }[]; structured_content?: { files?: string[]; model?: string } };
                const files = result.structured_content?.files ?? [];
                const text = (result.content ?? []).map((c) => c.text ?? "").join("\n");
                const error = (item.error as { message?: string } | null)?.message ?? (item.status === "failed" || (!files.length && type === "item.completed") ? text || "Video generation failed." : "");
                put({ kind: "video", id, prompt: String(args.prompt ?? ""), model: String(result.structured_content?.model ?? args.model ?? "minimax-h3-chili-image-to-video"), files, error, running: type !== "item.completed" });
                break;
              }
              // The image tool (electron/image-tool.cjs).
              if (item.tool !== "generate_image") break;
              const args = (item.arguments ?? {}) as { prompt?: string; model?: string; reference_images?: string[] };
              const result = (item.result ?? {}) as { content?: { type: string; text?: string }[]; structured_content?: { files?: string[]; model?: string } };
              const files = result.structured_content?.files ?? [];
              const text = (result.content ?? []).map((c) => c.text ?? "").join("\n");
              const error = (item.error as { message?: string } | null)?.message ?? (item.status === "failed" || (!files.length && type === "item.completed") ? text || "Image generation failed." : "");
              put({ kind: "image", id, prompt: String(args.prompt ?? ""), model: String(result.structured_content?.model ?? args.model ?? (Array.isArray(args.reference_images) && args.reference_images.length ? "qwen-image-3-edit" : "qwen-image-3-uncensored")), files, error, running: type !== "item.completed" });
              break;
            }
            case "error":
              if (!String(item.message).startsWith("Model metadata")) putError(agentError(String(item.message ?? "")));
              break;
          }
        } else if (type === "turn.failed" || type === "error") {
          if (type === "turn.failed") keepLive(convoId);
          const message = String((event.error as { message?: string })?.message ?? event.message ?? "The agent stopped.");
          putError(agentError(message));
        } else if (type === "turn.completed") {
          liveText.edit(convoId, () => NO_LIVE, true);
        } else if (type === "run.exited") {
          keepLive(convoId);
          // A run the user stopped exits with an error by design: nothing to report.
          // The exit log only matters when nothing better was reported ("The agent stopped." after a real error is noise).
          if (event.code && event.stderr && !stopped.current.has(runId) && !hasError()) putError(agentError(String(event.stderr)));
          update(convoId, (c) => ({ ...c, turns: settleRunning(c.turns) }));
          finish(runId);
          // After the first exchange, a fast model names the conversation (unless the user did).
          const c = convosRef.current.find((x) => x.id === convoId);
          if (c && !c.named && c.turns.length === 2) {
            const first = splitAttachments(c.turns[0].text).text;
            if (first) suggestTitle(first).then((t) => t && update(convoId, (x) => (x.named ? x : { ...x, title: t })));
          }
        }
      }),
    [update, upsert, finish, keepLive],
  );

  const send = useCallback(
    async (convo: Conversation, prompt: string) => {
      const runId = uid();
      runOf.current.set(runId, convo.id);
      setRunning(convo.id, true);
      update(convo.id, (c) => ({
        ...c,
        title: c.turns.length || c.title !== DEFAULT_TITLE ? c.title : titleOf(prompt),
        turns: [...c.turns, { role: "user", text: prompt }, { role: "assistant", text: "", items: [], model: c.model }],
        draft: undefined, // a rewound message waiting in the composer has now been sent
        updated: Date.now(),
      }));
      // The first message of a branch starts a new agent session: give it the conversation so far.
      const agentPrompt = !convo.threadId && convo.turns.length > 0 ? branchContext(convo.turns) + prompt : prompt;
      const r = await window.ou.startAgent({ runId, threadId: convo.threadId, prompt: agentPrompt, cwd: convo.folder!, model: convo.model });
      if (r.error) {
        upsert(convo.id, { kind: "error", id: uid(), text: agentError(r.error) });
        finish(runId);
      }
    },
    [update, upsert, finish, setRunning],
  );

  // Stop ends the run and everything it started. If the run has not reported back within 3 seconds, the
  // conversation is freed anyway, so it can never stay stuck on "working".
  const stop = useCallback(
    (convoId: string) => {
      const ids = [...runOf.current].filter(([, c]) => c === convoId).map(([r]) => r);
      if (!ids.length) return setRunning(convoId, false);
      keepLive(convoId);
      update(convoId, (c) => ({ ...c, turns: settleRunning(c.turns) }));
      for (const runId of ids) {
        stopped.current.add(runId);
        void window.ou.stopAgent(runId);
        setTimeout(() => runOf.current.has(runId) && finish(runId), 3000);
      }
    },
    [update, finish, setRunning, keepLive],
  );

  return useMemo(() => ({ busy, send, stop }), [busy, send, stop]);
}

function AgentView({
  convo,
  models,
  runs,
  update,
  onSpent,
  onBranch,
  onOpen,
  bar,
}: {
  convo: Conversation;
  models: ModelInfo[];
  runs: AgentRuns;
  update: Update;
  onSpent: () => void;
  onBranch: (upTo: number, draft?: string) => void;
  onOpen: (id: string) => void;
  bar: React.ReactNode;
}) {
  const busy = runs.busy.has(convo.id);
  const [editingTitle, setEditingTitle] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [draft, setDraft] = useState(convo.draft ?? "");
  // A branch made with "Edit in a branch" opens with the message in the composer, once.
  useEffect(() => {
    if (convo.draft !== undefined) update(convo.id, (c) => ({ ...c, draft: undefined }));
  }, [convo.id]); // eslint-disable-line react-hooks/exhaustive-deps
  // Opens at the very end and stays there as pictures load and replies stream, unless the user scrolls up to read.
  const scroller = useStickToEnd(convo.turns.length);
  const live = useLive(convo.id);
  const streaming = busy && Boolean(live.text);
  // Rewind (on the user's own messages, like Claude's app): the conversation goes back to just before that
  // message, everything from it on is removed, and the message lands in the composer to change and send,
  // as "Edit in a branch" does but in place. The agent's session is dropped too (it remembers every turn),
  // so the next message starts a new session that is given the turns kept (branchContext), as a branch's
  // first message is. Undo puts it all back until the next message is sent or the conversation is left.
  // The message is saved as the conversation's draft, so a restart before sending keeps it.
  const [composerKey, setComposerKey] = useState(0); // a new composer picks up the message's attachments
  const [undo, setUndo] = useState<{ before: Conversation; draft: string } | null>(null);
  const rewind = (at: number) => {
    const text = convo.turns[at].text;
    setUndo({ before: convo, draft });
    update(convo.id, (c) => ({
      ...c,
      turns: c.turns.slice(0, at),
      threadId: undefined,
      // Back to its first message: a new conversation again, named after what is sent next.
      title: at === 0 && !c.named ? DEFAULT_TITLE : c.title,
      // A public link keeps what it had; "Update link" offers the messages sent from here on.
      shared: c.shared && { ...c.shared, turns: Math.min(c.shared.turns, at) },
      draft: text,
      updated: Date.now(),
    }));
    setDraft(text);
    setComposerKey((k) => k + 1);
  };
  const undoRewind = () => {
    if (!undo) return;
    const { before } = undo;
    update(convo.id, (c) => ({
      ...c,
      turns: before.turns,
      threadId: before.threadId,
      title: c.title === DEFAULT_TITLE ? before.title : c.title, // a rename since then stays
      shared: before.shared,
      draft: undefined,
      updated: before.updated,
    }));
    setDraft(undo.draft);
    setComposerKey((k) => k + 1);
    setUndo(null);
  };
  const send = (prompt: string) => {
    setUndo(null);
    void runs.send(convo, prompt);
  };
  const stop = () => runs.stop(convo.id);

  const modelName = (id?: string) => models.find((m) => m.id === id)?.name ?? id ?? "";
  // A model picked mid-conversation has none of it cached: its first reply reads the whole conversation
  // again at the full rate, which takes a while on a long one (feedback fb_50da63bd5257: a customer stopped
  // such a reply as it was about to start, and paid for the reading). Said beside the picker until it is sent.
  const lastModel = convo.turns.findLast((t) => t.role === "assistant")?.model;
  const switched = !busy && Boolean(lastModel) && lastModel !== convo.model && (convo.contextTokens ?? Infinity) >= SWITCH_NOTE_TOKENS;
  const lastItems = convo.turns[convo.turns.length - 1]?.items ?? [];
  const running = lastItems.findLast((i) => i.kind === "command" && i.running) as Extract<AgentItem, { kind: "command" }> | undefined;
  const drawing = lastItems.some((i) => i.kind === "image" && i.running);
  const filming = lastItems.some((i) => i.kind === "video" && i.running);
  const browsing = lastItems.findLast((i) => i.kind === "web" && i.running) as Extract<AgentItem, { kind: "web" }> | undefined;

  return (
    <>
      <header className={`drag flex h-[52px] shrink-0 items-center gap-3 border-b border-tint/[0.06] pl-3 ${WIN ? "pr-[150px]" : "pr-6"}`}>
        {bar}
        <div className="min-w-0 flex-1 pl-3">
          {editingTitle ? (
            <div className="max-w-[420px]">
              <TitleInput
                value={convo.title}
                onDone={(t) => {
                  setEditingTitle(false);
                  if (t) update(convo.id, (x) => ({ ...x, title: t, named: true }));
                }}
              />
            </div>
          ) : (
            <button
              onClick={() => setEditingTitle(true)}
              title="Rename"
              className="no-drag group flex max-w-full items-center gap-1.5 rounded-md px-1.5 py-0.5 hover:bg-tint/[0.05]"
            >
              <span className="truncate text-[13.5px] font-medium">{convo.title}</span>
              <Pencil className="h-3 w-3 shrink-0 text-fg-3 opacity-0 group-hover:opacity-100" />
            </button>
          )}
        </div>
        <ShareButton convo={convo} onConversation={() => setSharing(true)} />
        <span title={convo.folder} className="no-drag flex max-w-[260px] items-center gap-1.5 rounded-md bg-tint/[0.05] px-2 py-1 text-[11.5px] text-fg-2">
          <Folder className="h-3.5 w-3.5 shrink-0" />
          <span className="truncate">{folderName(convo.folder)}</span>
        </span>
      </header>
      {sharing && <ShareDialog convo={convo} update={update} onClose={() => setSharing(false)} />}

      <div ref={scroller} className="flex-1 overflow-y-auto">
        <div className="mx-auto flex max-w-[760px] flex-col gap-6 px-6 py-8">
          {convo.turns.length === 0 && (
            <div className="mt-[12vh] text-center">
              <p className="text-[20px] font-semibold tracking-tight">How can I help?</p>
              <p className="mt-1.5 text-[13px] text-fg-3">Working in {convo.folder}</p>
            </div>
          )}
          {convo.branchedFrom && (
            <button
              onClick={() => onOpen(convo.branchedFrom!.id)}
              className="self-center rounded-full bg-tint/[0.05] px-3 py-1 text-[11.5px] text-fg-3 transition-colors hover:text-fg"
            >
              Branched from {convo.branchedFrom.title}
            </button>
          )}
          {convo.turns.map((t, i) =>
            t.role === "user" ? (
              <div key={i} className="group flex flex-col items-end gap-1">
                <UserMessage text={t.text} />
                {!busy && (
                  <div className="flex items-center gap-3 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
                    <button
                      onClick={() => onBranch(i, t.text)}
                      title="Start a new conversation from just before this message, with it in the composer to change"
                      className="text-[11.5px] text-fg-3 hover:text-fg"
                    >
                      Edit in a branch
                    </button>
                    <button
                      onClick={() => rewind(i)}
                      title="Go back to just before this message: everything after it is removed, and it goes back in the composer to change and send"
                      className="flex items-center gap-1 text-[11.5px] text-fg-3 hover:text-fg"
                    >
                      <Rewind className="h-3 w-3" />
                      Rewind
                    </button>
                  </div>
                )}
              </div>
            ) : (
              <div key={i} className="group flex flex-col gap-2">
                <div className="flex items-center gap-2 text-[11.5px] text-fg-3">
                  <img src={logo} alt="" className="h-4 w-4 rounded" />
                  <span>{modelName(t.model)}</span>
                </div>
                {(t.items ?? []).map((it) => (
                  <AgentItemView key={it.id} item={it} />
                ))}
                {busy && i === convo.turns.length - 1 && live.reasoning && <AgentItemView live item={{ kind: "reasoning", id: "live-reasoning", text: live.reasoning }} />}
                {busy && i === convo.turns.length - 1 && live.text && <AgentItemView item={{ kind: "message", id: "live-text", text: live.text }} />}
                {busy && i === convo.turns.length - 1 && !streaming && (
                  <div className="flex items-center gap-2 py-1 text-[12.5px] text-fg-3">
                    <Spinner />
                    <span className="truncate">{filming
                        ? "Generating video"
                        : drawing
                          ? "Generating image"
                          : browsing
                            ? browsing.action === "search"
                              ? "Searching the web"
                              : `Reading ${shortUrl(browsing.target).slice(0, 60)}`
                            : running
                              ? `Running ${cleanCommand(running.command).slice(0, 60)}`
                              : "Thinking"}</span>
                  </div>
                )}
                {!(busy && i === convo.turns.length - 1) && (
                  <button
                    onClick={() => onBranch(i + 1)}
                    title="Start a new conversation that continues from this reply; this one stays as it is"
                    className="self-start text-[11.5px] text-fg-3 opacity-0 transition-opacity hover:text-fg group-hover:opacity-100"
                  >
                    Branch from here
                  </button>
                )}
              </div>
            ),
          )}
          {undo && !busy && (
            <div className="flex items-center gap-2 self-center rounded-full bg-tint/[0.05] px-3 py-1 text-[11.5px] text-fg-3">
              <Rewind className="h-3 w-3" />
              Rewound to your message
              <button onClick={undoRewind} className="font-medium text-fg-2 transition-colors hover:text-fg">
                Undo
              </button>
            </div>
          )}
        </div>
      </div>

      <Composer
        key={composerKey}
        busy={busy}
        draft={draft}
        setDraft={setDraft}
        onSend={send}
        onStop={stop}
        note={
          switched && (
            <>New model: the next reply reads the whole conversation again{convo.contextTokens ? ` (~${tokenCount(convo.contextTokens)} tokens)` : ""} and may take longer to start.</>
          )
        }
        picker={<ModelPicker value={convo.model} models={models} onChange={(m) => update(convo.id, (c) => ({ ...c, model: m, modelPicked: true }))} />}
      />
    </>
  );
}

// 147000 -> "147k", 4200 -> "4.2k".
const tokenCount = (n: number) => (n < 1000 ? String(n) : n < 10000 ? `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k` : `${Math.round(n / 1000)}k`);
// Below this a re-read takes about a second: the model-switch note would only be noise.
const SWITCH_NOTE_TOKENS = 20000;

// Shell wrappers Codex adds around a command: /bin/zsh -lc on Mac, PowerShell -Command on Windows.
const cleanCommand = (cmd: string) =>
  cmd
    .replace(/^\/bin\/(zsh|bash) -lc /, "")
    .replace(/^"?(?:[^"]*[\\/])?(?:powershell|pwsh)(?:\.exe)?"?\s+(?:-\w+\s+)*?-Command\s+/i, "")
    .replace(/^(["'])([\s\S]*)\1$/, "$2");

// Memoized: while a reply streams, the conversation re-renders every 40 ms, and finished items have not changed.
// While a reply is still being written, the collapsed "Thought:" line shows the END of the thinking so far: the first
// line never changes during a long think (Kimi can reason for 2+ minutes), which looked like a stuck chat to users
// (2026-12-05 feedback: "one of the Kimi chats stops responding while using up tokens; the status says thinking").
function latestThought(text: string): string {
  const lines = text.split("\n").filter((l) => l.trim());
  const last = (lines[lines.length - 1] ?? "").trim();
  return last.length > 140 ? `…${last.slice(-140)}` : last;
}

const AgentItemView = memo(function AgentItemView({ item, live = false }: { item: AgentItem; live?: boolean }) {
  const [open, setOpen] = useState(false);
  switch (item.kind) {
    case "message":
      return <div className="md break-words" dangerouslySetInnerHTML={{ __html: md(item.text) }} />;
    case "reasoning":
      return (
        <button onClick={() => setOpen(!open)} className="group flex items-start gap-1.5 text-left text-[12.5px] text-fg-3 hover:text-fg-2">
          <ChevronRight className={`mt-[3px] h-3 w-3 shrink-0 transition-transform ${open ? "rotate-90" : ""}`} />
          <span className={open ? "whitespace-pre-wrap leading-relaxed" : "line-clamp-1"}>{open ? item.text : `Thought: ${live ? latestThought(item.text) : item.text}`}</span>
        </button>
      );
    case "command": {
      const ok = !item.running && !item.exitCode;
      return (
        <div className="overflow-hidden rounded-lg border border-tint/[0.07] bg-tint/[0.02]">
          <button onClick={() => setOpen(!open)} className="flex w-full items-center gap-2.5 px-3 py-2 text-left hover:bg-tint/[0.03]">
            <span className={item.running ? "text-blue" : ok ? "text-ok" : "text-bad"}>
              {item.running ? <Spinner /> : ok ? <Check className="h-3.5 w-3.5" /> : <X className="h-3.5 w-3.5" />}
            </span>
            <Terminal className="h-3.5 w-3.5 shrink-0 text-fg-3" />
            <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-fg-2">{cleanCommand(item.command)}</span>
            {item.output && <ChevronRight className={`h-3 w-3 shrink-0 text-fg-3 transition-transform ${open ? "rotate-90" : ""}`} />}
          </button>
          {open && item.output && (
            <pre className="max-h-72 overflow-auto border-t border-tint/[0.06] bg-well px-3.5 py-2.5 font-mono text-[11.5px] leading-relaxed text-fg-2">{item.output}</pre>
          )}
        </div>
      );
    }
    case "file":
      return (
        <div className="flex flex-wrap gap-1.5">
          {item.summary.split("\n").map((line) => {
            const [kind, path] = line.split("\t");
            return (
              <span key={line} className="flex items-center gap-1.5 rounded-md border border-tint/[0.07] bg-tint/[0.03] px-2 py-1 font-mono text-[11.5px] text-fg-2">
                <File className="h-3.5 w-3.5 text-fg-3" />
                <span className="text-fg-3">{kind === "add" ? "Created" : kind === "delete" ? "Deleted" : "Edited"}</span>
                {path?.split("/").pop()}
              </span>
            );
          })}
        </div>
      );
    case "image":
      return (
        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-2 text-[12.5px] text-fg-3">
            <span className={item.running ? "text-blue" : item.error ? "text-bad" : "text-ok"}>
              {item.running ? <Spinner /> : item.error ? <X className="h-3.5 w-3.5" /> : <Check className="h-3.5 w-3.5" />}
            </span>
            <ImageIcon className="h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0 truncate">
              {item.running ? "Generating" : "Generated"} with {item.model}: <span className="text-fg-2">{item.prompt}</span>
            </span>
          </div>
          {item.files.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {item.files.map((f) => (
                <LocalImage key={f} file={f} />
              ))}
            </div>
          )}
          {item.error && <div className="whitespace-pre-wrap break-words rounded-lg border border-bad/30 bg-bad/[0.06] px-3 py-2 text-[12.5px] text-bad">{item.error}</div>}
        </div>
      );
    case "video":
      return (
        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-2 text-[12.5px] text-fg-3">
            <span className={item.running ? "text-blue" : item.error ? "text-bad" : "text-ok"}>
              {item.running ? <Spinner /> : item.error ? <X className="h-3.5 w-3.5" /> : <Check className="h-3.5 w-3.5" />}
            </span>
            <VideoIcon className="h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0 truncate">
              {item.running ? "Generating video" : "Generated video"} with {item.model}: <span className="text-fg-2">{item.prompt}</span>
            </span>
          </div>
          {item.files.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {item.files.map((f) => (
                <LocalVideo key={f} file={f} />
              ))}
            </div>
          )}
          {item.error && <div className="whitespace-pre-wrap break-words rounded-lg border border-bad/30 bg-bad/[0.06] px-3 py-2 text-[12.5px] text-bad">{item.error}</div>}
        </div>
      );
    case "web": {
      // A search: the query, and on click the links found. A page read: its address, opening it in the browser.
      const search = item.action === "search";
      const failed = !item.running && Boolean(item.error);
      const head = (
        <>
          <span className={item.running ? "text-blue" : failed ? "text-bad" : "text-ok"}>
            {item.running ? <Spinner /> : failed ? <X className="h-3.5 w-3.5" /> : <Check className="h-3.5 w-3.5" />}
          </span>
          {search ? <Search className="h-3.5 w-3.5 shrink-0 text-fg-3" /> : <Globe className="h-3.5 w-3.5 shrink-0 text-fg-3" />}
          <span className="min-w-0 flex-1 truncate text-[12.5px] text-fg-3">
            {search ? (item.running ? "Searching the web" : "Searched the web") : item.running ? "Reading" : "Read"}{" "}
            <span className="text-fg-2">{search ? item.target : shortUrl(item.target)}</span>
          </span>
          {search && !item.running && !failed && (
            <span className="shrink-0 text-[11.5px] text-fg-3">{item.results.length ? `${item.results.length} result${item.results.length === 1 ? "" : "s"}` : "No results"}</span>
          )}
        </>
      );
      const row = "flex w-full items-center gap-2.5 px-3 py-2 text-left hover:bg-tint/[0.03]";
      const more = failed || (search && item.results.length > 0);
      return (
        <div className="overflow-hidden rounded-lg border border-tint/[0.07] bg-tint/[0.02]">
          {more ? (
            <button onClick={() => setOpen(!open)} className={row}>
              {head}
              <ChevronRight className={`h-3 w-3 shrink-0 text-fg-3 transition-transform ${open ? "rotate-90" : ""}`} />
            </button>
          ) : !search && webHref(item.target) ? (
            <a href={webHref(item.target)} target="_blank" rel="noreferrer" title={item.target} className={row}>
              {head}
            </a>
          ) : (
            <div className={row}>{head}</div>
          )}
          {open && failed && <div className="whitespace-pre-wrap break-words border-t border-tint/[0.06] px-3.5 py-2.5 text-[12px] text-bad">{item.error}</div>}
          {open && !failed && search && (
            <div className="flex flex-col border-t border-tint/[0.06] py-1">
              {item.results.map((r, n) =>
                webHref(r.url) ? (
                  <a key={n} href={webHref(r.url)} target="_blank" rel="noreferrer" title={r.url} className="flex items-baseline gap-2 px-3.5 py-1 text-[12.5px] hover:bg-tint/[0.03]">
                    <span className="min-w-0 truncate text-fg-2">{r.title || r.url}</span>
                    <span className="shrink-0 text-[11.5px] text-fg-3">{shortUrl(r.url, true)}</span>
                  </a>
                ) : null,
              )}
            </div>
          )}
        </div>
      );
    }
    case "error":
      return <div className="whitespace-pre-wrap break-words rounded-lg border border-bad/30 bg-bad/[0.06] px-3 py-2 text-[12.5px] text-bad">{agentError(item.text)}</div>;
  }
});

// A web tool call as a step. The tool answers in text only (structured content would be all the model
// sees), so the links found and the page read come from its text: "N. title" then "   url" per result;
// "Page <url> (redirected to <url>), characters ...". A finished reply in neither form is its error.
function webStep(tool: string, args: { query?: string; url?: string }, text: string, done: boolean, failed: string): Omit<Extract<AgentItem, { kind: "web" }>, "id"> {
  const search = tool === "web_search";
  const page = text.match(/^Page (\S+)(?: \(redirected to (\S+)\))?, characters /) ?? text.match(/^(\S+) is not a text page/);
  const ok = search ? /^(No web results|Web results) for /.test(text) : Boolean(page);
  return {
    kind: "web",
    action: search ? "search" : "read",
    target: search ? String(args.query ?? "") : (page?.[2] ?? page?.[1] ?? String(args.url ?? "")),
    results: search ? [...text.matchAll(/^\d+\. (.+)\n {3}(https?:\/\/\S+)$/gm)].slice(0, 20).map((m) => ({ title: m[1], url: m[2] })) : [],
    error: failed || (done && !ok ? text || (search ? "Web search failed." : "Could not read the page.") : ""),
    running: !done,
  };
}

// Web addresses in web steps: only http(s) become links (they open in the system browser, see main.cjs);
// shown short, without the scheme and "www." (hostOnly: just the site).
const webHref = (url: string) => (/^https?:\/\//i.test(url) ? url : undefined);
function shortUrl(url: string, hostOnly = false) {
  try {
    const u = new URL(url);
    const host = u.host.replace(/^www\./, "");
    return hostOnly ? host : host + (u.pathname === "/" ? "" : u.pathname) + u.search;
  } catch {
    return url;
  }
}

// What the user sent: their attachments (thumbnails and chips), then their text. The <..._attached> tags
// stay in the stored text for the agent; they are never shown.
function UserMessage({ text }: { text: string }) {
  const m = splitAttachments(text);
  return (
    <>
      {m.attachments.length > 0 && (
        <div className="flex max-w-[85%] flex-wrap items-center justify-end gap-2">
          {m.attachments.map((a) => (a.image ? <LocalImage key={a.file} file={a.file} small /> : <FileChip key={a.file} file={a.file} />))}
        </div>
      )}
      {m.text && (
        <div className="max-w-[85%] whitespace-pre-wrap break-words rounded-2xl rounded-br-md bg-tint/[0.08] px-4 py-2.5 text-[14.5px] leading-relaxed">
          {m.text}
        </div>
      )}
    </>
  );
}

// An attached file that is not a picture: its name; a click shows it in Finder / Explorer.
function FileChip({ file }: { file: string }) {
  return (
    <button
      onClick={() => window.ou.showFile(file)}
      title={file}
      className="flex max-w-[260px] items-center gap-2 rounded-lg border border-tint/10 bg-tint/[0.04] px-3 py-2 text-[12.5px] text-fg-2 transition-colors hover:border-tint/25 hover:text-fg"
    >
      <File className="h-3.5 w-3.5 shrink-0" />
      <span className="truncate">{baseName(file)}</span>
    </button>
  );
}

// A picture the image tool saved in the conversation's folder, or one the user pasted (small);
// opens in the default image viewer on click.
function LocalImage({ file, small = false }: { file: string; small?: boolean }) {
  const [src, setSrc] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    window.ou.readImage(file).then((s) => live && setSrc(s));
    return () => {
      live = false;
    };
  }, [file]);
  if (src === null) return <span className="rounded-md bg-tint/[0.04] px-2 py-1 font-mono text-[11.5px] text-fg-3">{file.split(/[\\/]/).pop()} (moved or deleted)</span>;
  return (
    <button onClick={() => window.ou.openImage(file)} title={file} className="overflow-hidden rounded-xl border border-tint/[0.07] bg-tint/[0.03] hover:border-tint/20">
      {src ? (
        <img src={src} alt="" className={`block object-contain ${small ? "max-h-[180px] max-w-[240px]" : "max-h-[360px] max-w-[360px]"}`} />
      ) : (
        <div className={`grid place-items-center ${small ? "h-[100px] w-[100px]" : "h-[200px] w-[200px]"}`}>
          <Spinner />
        </div>
      )}
    </button>
  );
}

// A clip the video tool saved in the conversation's folder: played inline from a blob: URL of its bytes
// (freed when it leaves the screen); its name below opens it in the default video player.
const VIDEO_TYPES: Record<string, string> = { mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime" };
function LocalVideo({ file }: { file: string }) {
  const [src, setSrc] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    let url = "";
    window.ou.readVideo(file).then((bytes) => {
      if (!live) return;
      if (!bytes) return setSrc(null);
      const type = VIDEO_TYPES[file.split(".").pop()?.toLowerCase() ?? ""] ?? "video/mp4";
      url = URL.createObjectURL(new Blob([bytes as BlobPart], { type }));
      setSrc(url);
    });
    return () => {
      live = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [file]);
  if (src === null) return <span className="rounded-md bg-tint/[0.04] px-2 py-1 font-mono text-[11.5px] text-fg-3">{baseName(file)} (moved or deleted)</span>;
  return (
    <div className="flex flex-col items-start gap-1.5">
      <div className="overflow-hidden rounded-xl border border-tint/[0.07] bg-well">
        {src ? (
          <video src={src} controls playsInline preload="metadata" className="block max-h-[360px] max-w-[480px]" />
        ) : (
          <div className="grid h-[200px] w-[320px] place-items-center">
            <Spinner />
          </div>
        )}
      </div>
      <button onClick={() => window.ou.openVideo(file)} title={`Open ${file} in your video player`} className="flex max-w-[480px] items-center gap-1.5 text-[11.5px] text-fg-3 hover:text-fg">
        <VideoIcon className="h-3.5 w-3.5 shrink-0" />
        <span className="truncate">{baseName(file)}</span>
      </button>
    </div>
  );
}

function Purchase({ topUpKey, onKey, onDone }: { topUpKey?: string; onKey?: (k: string) => void; onDone?: () => void }) {
  const [state, setState] = useState<"idle" | "waiting" | "error" | "done">("idle");
  const [message, setMessage] = useState("");
  const buy = async (credits: number) => {
    try {
      setState("waiting");
      setMessage("Finish the payment in your browser. This updates by itself when it clears.");
      const p = await startPurchase(credits, topUpKey);
      await window.ou.openUrl(p.payment_url);
      for (let i = 0; i < 180; i++) {
        await new Promise((r) => setTimeout(r, 4000));
        const s = await pollPurchase(p.session_id, p.claim_token);
        if (s.status === "paid") {
          if (s.api_key && onKey) onKey(s.api_key);
          setState("done");
          setMessage("Payment received.");
          onDone?.();
          return;
        }
        if (s.status === "expired") throw new Error("The payment link expired. Try again.");
      }
      throw new Error("Timed out waiting for the payment.");
    } catch (e) {
      setState("error");
      setMessage(e instanceof Error ? e.message : String(e));
    }
  };
  return (
    <div>
      <div className="grid grid-cols-3 gap-2">
        {PACKS.map((c) => (
          <button
            key={c}
            disabled={state === "waiting"}
            onClick={() => buy(c)}
            className="rounded-lg border border-tint/10 py-2.5 text-[14px] font-medium tabular-nums text-fg transition-colors hover:border-tint/20 hover:bg-tint/[0.05] disabled:opacity-40"
          >
            ${c / 100}
          </button>
        ))}
      </div>
      {message && (
        <p className={`mt-2.5 flex items-center gap-2 text-[12px] ${state === "error" ? "text-bad" : state === "done" ? "text-ok" : "text-fg-2"}`}>
          {state === "waiting" && <Spinner className="h-3 w-3" />}
          {message}
        </p>
      )}
    </div>
  );
}

// A promo code from OpenUncensored: a new key with free credit that works only in this app install.
// The main process swaps it in and keeps the key that was in use, to switch back to in Settings.
function PromoCode({ onKey }: { onKey: (k: string) => void }) {
  const [code, setCode] = useState("");
  const [state, setState] = useState<"idle" | "busy" | "error" | "done">("idle");
  const [message, setMessage] = useState("");
  const valid = /^[A-Za-z0-9][A-Za-z0-9 -]{4,40}$/.test(code.trim());
  const redeem = async () => {
    if (!valid || state === "busy") return;
    setState("busy");
    setMessage("");
    const r = await window.ou.redeemPromo(code.trim());
    if (!r.key) {
      setState("error");
      setMessage(r.error ?? "That promo code did not work.");
      return;
    }
    setState("done");
    setCode("");
    setMessage(`Added $${((r.credits_cents ?? 0) / 100).toFixed(2)} of promo credit. It works only in this app.`);
    onKey(r.key);
  };
  return (
    <div>
      <div className="flex gap-2">
        <input
          value={code}
          onChange={(e) => setCode(e.target.value.toUpperCase())}
          onKeyDown={(e) => e.key === "Enter" && redeem()}
          placeholder="OU-XXXX-XXXX"
          spellCheck={false}
          className="min-w-0 flex-1 rounded-lg border border-tint/10 bg-ink px-3 py-2 font-mono text-[12px] uppercase outline-none transition-colors focus:border-focus"
        />
        <button
          disabled={!valid || state === "busy"}
          onClick={redeem}
          className="flex items-center gap-1.5 rounded-lg bg-fg px-3.5 py-2 text-[12.5px] font-medium text-ink transition-opacity disabled:opacity-30"
        >
          {state === "busy" && <Spinner className="h-3 w-3" />}
          Redeem
        </button>
      </div>
      {message && <p className={`mt-2.5 text-[12px] ${state === "error" ? "text-bad" : "text-ok"}`}>{message}</p>}
    </div>
  );
}

function KeySetup({ onKey }: { onKey: (k: string) => void }) {
  const [value, setValue] = useState("");
  const valid = useMemo(() => /^ou-cus_[A-Za-z0-9]+-[a-f0-9]{40}$/.test(value.trim()), [value]);
  return (
    <div className="flex h-full flex-col bg-ink">
      <div className="drag h-[52px] shrink-0" />
      <div className="flex flex-1 items-center justify-center px-6 pb-12">
        <div className="w-full max-w-[400px]">
          <img src={logo} alt="" className="h-11 w-11 rounded-xl" />
          <h1 className="mt-5 text-[26px] font-semibold tracking-tight">OpenUncensored</h1>
          <div className="mt-7 rounded-2xl border border-tint/[0.08] bg-ink-3 p-5">
            <p className="text-[13.5px] font-medium">Get started with credits</p>
            <p className="mb-3.5 mt-1 text-[12.5px] text-fg-3">Pay by card in your browser. Your key arrives here automatically.</p>
            <Purchase onKey={onKey} />
          </div>
          <div className="mt-3 rounded-2xl border border-tint/[0.08] bg-ink-3 p-5">
            <p className="text-[13.5px] font-medium">Already have a key?</p>
            <div className="mt-3 flex gap-2">
              <input
                value={value}
                onChange={(e) => setValue(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && valid && onKey(value.trim())}
                placeholder="ou-cus_…"
                spellCheck={false}
                className="min-w-0 flex-1 rounded-lg border border-tint/10 bg-ink px-3 py-2 font-mono text-[12px] outline-none transition-colors focus:border-focus"
              />
              <button
                disabled={!valid}
                onClick={() => onKey(value.trim())}
                className="rounded-lg bg-fg px-3.5 py-2 text-[12.5px] font-medium text-ink transition-opacity disabled:opacity-30"
              >
                Continue
              </button>
            </div>
            <button
              onClick={() => window.ou.openUrl(RECOVER_URL)}
              className="mt-3 block text-left text-[12px] text-fg-3 underline decoration-tint/20 underline-offset-4 transition-colors hover:text-fg hover:decoration-tint/60"
            >
              Lost your key? Get a new one by email, with the same credits
            </button>
          </div>
          <div className="mt-3 rounded-2xl border border-tint/[0.08] bg-ink-3 p-5">
            <p className="text-[13.5px] font-medium">Have a promo code?</p>
            <div className="mt-3">
              <PromoCode onKey={onKey} />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function Settings({
  apiKey,
  credit,
  promo,
  onKey,
  onClose,
  onRefresh,
  onSignOut,
}: {
  apiKey: string;
  credit: number | null;
  promo: boolean;
  onKey: (k: string) => void;
  onClose: () => void;
  onRefresh: () => void;
  onSignOut: () => void;
}) {
  // The key used before this one (a bought key while a promo key is in use, or the other way round).
  const [previous, setPrevious] = useState<string | null>(null);
  useEffect(() => {
    window.ou.previousKey().then(setPrevious);
  }, [apiKey]);
  const swap = async () => {
    const k = await window.ou.swapKey();
    if (k) onKey(k);
  };
  // The key lives only on this computer and, when bought in the app, was never shown: removing it
  // without a copy loses the credits on it. So removal asks first and offers a copy.
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    if (await window.ou.copyKey()) {
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    }
  };
  useEffect(() => {
    const esc = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (confirmRemove) setConfirmRemove(false);
      else onClose();
    };
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, [onClose, confirmRemove]);
  const device = WIN ? "PC" : "Mac";
  return (
    <div className="fixed inset-0 z-30 flex items-center justify-center bg-scrim backdrop-blur-[2px]" onClick={onClose}>
      <div
        className="scroll-thin max-h-[calc(100vh-48px)] w-full max-w-[440px] overflow-y-auto rounded-2xl border border-tint/10 bg-panel p-6 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <h2 className="text-[16px] font-semibold">Settings</h2>
          <button onClick={onClose} className="rounded-md p-1 text-fg-3 hover:bg-tint/[0.07] hover:text-fg">
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="mt-5 rounded-xl bg-tint/[0.03] p-4">
          <p className="text-[12px] text-fg-3">Balance</p>
          <p className="mt-0.5 text-[28px] font-semibold tabular-nums tracking-tight">{typeof credit === "number" ? `$${credit.toFixed(2)}` : "–"}</p>
          <div className="mt-1 flex items-center justify-between gap-3">
            <p className="text-[11.5px] text-fg-3">
              {promo ? "Promo key" : "Key"} ending …{apiKey.slice(-4)}, stored only on this computer
            </p>
            <button
              onClick={copy}
              className="shrink-0 rounded-md border border-tint/10 px-2 py-1 text-[11.5px] text-fg-2 transition-colors hover:border-tint/25 hover:text-fg"
            >
              {copied ? "Copied" : "Copy key"}
            </button>
          </div>
        </div>
        {promo && (
          <p className="mt-2.5 text-[11.5px] leading-relaxed text-fg-3">
            Promo credit works only in this app and cannot be topped up. Buying credit below gives you a new key.
          </p>
        )}
        {previous && (
          <div className="mt-2.5 flex items-center justify-between gap-3">
            <p className="text-[11.5px] text-fg-3">Also saved: key ending …{previous}</p>
            <button
              onClick={swap}
              className="shrink-0 rounded-md border border-tint/10 px-2 py-1 text-[11.5px] text-fg-2 transition-colors hover:border-tint/25 hover:text-fg"
            >
              Switch to it
            </button>
          </div>
        )}
        <p className="mb-2.5 mt-5 text-[13px] font-medium">Add credit</p>
        {promo ? <Purchase onKey={onKey} onDone={onRefresh} /> : <Purchase topUpKey={apiKey} onDone={onRefresh} />}
        <p className="mb-2.5 mt-5 text-[13px] font-medium">Promo code</p>
        <PromoCode onKey={onKey} />
        <p id="appearance-label" className="mb-2.5 mt-5 text-[13px] font-medium">Appearance</p>
        <ThemePicker />
        <p className="mb-1.5 mt-5 text-[13px] font-medium">Skills</p>
        <SkillsSettings />
        <p className="mb-1.5 mt-5 text-[13px] font-medium">Plugins</p>
        <PluginsSettings />
        {confirmRemove ? (
          <div className="mt-6 rounded-xl border border-bad/30 bg-bad/[0.06] p-4">
            <p className="text-[13px] font-medium">Remove your key from this {device}?</p>
            <p className="mt-1.5 text-[12px] leading-relaxed text-fg-2">
              This is the only copy of your key
              {typeof credit === "number" && credit > 0 ? `, and it holds $${credit.toFixed(2)} of credit` : ""}. Copy it
              first to use it again later. Without it you have to get a new key by email.
            </p>
            <div className="mt-3.5 flex flex-wrap gap-2">
              <button onClick={copy} className="rounded-lg bg-fg px-3 py-1.5 text-[12px] font-medium text-ink">
                {copied ? "Copied" : "Copy key"}
              </button>
              <button
                onClick={onSignOut}
                className="rounded-lg border border-bad/40 px-3 py-1.5 text-[12px] text-bad transition-colors hover:bg-bad/10"
              >
                Remove
              </button>
              <button
                onClick={() => setConfirmRemove(false)}
                className="rounded-lg px-3 py-1.5 text-[12px] text-fg-3 transition-colors hover:text-fg"
              >
                Cancel
              </button>
            </div>
          </div>
        ) : null}
        <div className="mt-6 flex items-center justify-between border-t border-tint/[0.06] pt-4">
          {confirmRemove ? (
            <span />
          ) : (
            <button onClick={() => setConfirmRemove(true)} className="text-[12px] text-fg-3 transition-colors hover:text-bad">
              Remove key from this {device}
            </button>
          )}
          <UpdateLine />
        </div>
      </div>
    </div>
  );
}

// Settings > Appearance: Dark (the default), Light or System (follows the OS). The main process saves the
// choice and applies it to the whole window at once (electron/main.cjs, theme:set).
const THEMES: { id: Theme; label: string }[] = [
  { id: "system", label: "System" },
  { id: "light", label: "Light" },
  { id: "dark", label: "Dark" },
];
function ThemePicker() {
  const [theme, setTheme] = useState<Theme | null>(null);
  useEffect(() => {
    window.ou.getTheme().then(setTheme);
  }, []);
  const pick = (t: Theme) => {
    setTheme(t);
    void window.ou.setTheme(t).then(setTheme);
  };
  return (
    <div role="radiogroup" aria-labelledby="appearance-label" className="grid grid-cols-3 gap-1 rounded-lg border border-tint/[0.08] p-1">
      {THEMES.map((t) => (
        <button
          key={t.id}
          role="radio"
          aria-checked={theme === t.id}
          onClick={() => pick(t.id)}
          className={`rounded-md py-1.5 text-[12.5px] transition-colors ${
            theme === t.id ? "bg-tint/[0.1] font-medium text-fg" : "text-fg-2 hover:bg-tint/[0.04] hover:text-fg"
          }`}
        >
          {t.label}
        </button>
      ))}
    </div>
  );
}

// Settings footer: this version, and a manual check (the app also checks every 4 hours).
function UpdateLine() {
  const [u, setU] = useState<UpdateState>({ status: "idle" });
  const [asked, setAsked] = useState(false);
  useEffect(() => {
    window.ou.getUpdate().then(setU);
    return window.ou.onUpdate(setU);
  }, []);
  const label =
    u.status === "ready"
      ? null
      : u.status === "installing"
        ? `Installing ${u.version}…`
        : u.status === "downloading"
        ? `Downloading ${u.version}…`
        : u.status === "checking"
          ? "Checking…"
          : u.status === "error" && asked
            ? "Update failed, try later"
            : asked
              ? "Up to date"
              : "Check for updates";
  return (
    <span className="flex items-center gap-2 text-[12px] text-fg-3">
      <span>v{u.current}</span>
      {u.status === "ready" ? (
        <button onClick={() => window.ou.installUpdate()} className="font-medium text-fg hover:underline">
          Relaunch to update to {u.version}
        </button>
      ) : (
        <button
          disabled={u.status === "checking" || u.status === "downloading"}
          onClick={() => {
            setAsked(true);
            window.ou.checkForUpdate();
          }}
          className="hover:text-fg disabled:hover:text-fg-3"
        >
          {label}
        </button>
      )}
    </span>
  );
}
