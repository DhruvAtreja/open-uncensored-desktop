import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Search } from "./icons";
import type { ModelInfo } from "./lib";

// A searchable popover: the top models first (in leaderboard order), then everything else. No rank numbers and no
// OpenUncensored Score are shown (Dhruv, 2026-12-04: "remove the numbering ... and remove their open uncensored score
// from the model pickers").

export function ModelPicker({ value, models, onChange }: { value: string; models: ModelInfo[]; onChange: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const current = models.find((m) => m.id === value);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? models.filter((m) => m.name.toLowerCase().includes(q) || m.id.includes(q)) : models;
  }, [models, query]);
  const ranked = filtered.filter((m) => m.rank);
  const others = filtered.filter((m) => !m.rank);
  const flat = [...ranked, ...others];

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !root.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [open]);
  useEffect(() => setCursor(0), [query, open]);

  const pick = (id: string) => {
    onChange(id);
    setOpen(false);
    setQuery("");
  };

  const row = (m: ModelInfo, i: number) => (
    <button
      key={m.id}
      onMouseEnter={() => setCursor(i)}
      onClick={() => pick(m.id)}
      className={`flex w-full items-center gap-3 rounded-lg px-2.5 py-2 text-left ${i === cursor ? "bg-tint/[0.07]" : ""}`}
    >
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px] text-fg">{m.name}</span>
      </span>
      <span className="w-4 shrink-0 text-blue">{m.id === value && <Check className="h-4 w-4" />}</span>
    </button>
  );

  return (
    <div ref={root} className="relative">
      <button
        onClick={() => setOpen(!open)}
        title="Change model"
        className="flex max-w-[360px] items-center gap-1.5 rounded-md px-1.5 py-0.5 text-[13px] text-fg transition-colors hover:bg-tint/[0.06]"
      >
        <span className="truncate">{current?.name ?? value}</span>
      </button>
      {open && (
        <div className="absolute bottom-full right-0 z-20 mb-2 w-[400px] overflow-hidden rounded-xl border border-tint/10 bg-ink-4 shadow-2xl shadow-shade">
          <div className="flex items-center gap-2 border-b border-line px-3 py-2.5">
            <Search className="h-4 w-4 text-fg-3" />
            <input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "ArrowDown") (e.preventDefault(), setCursor((c) => Math.min(c + 1, flat.length - 1)));
                else if (e.key === "ArrowUp") (e.preventDefault(), setCursor((c) => Math.max(c - 1, 0)));
                else if (e.key === "Enter" && flat[cursor]) pick(flat[cursor].id);
                else if (e.key === "Escape") setOpen(false);
              }}
              placeholder="Search models"
              className="flex-1 bg-transparent text-[13px] text-fg outline-none placeholder:text-fg-3"
            />
          </div>
          <div className="max-h-[360px] overflow-y-auto p-1.5">
            {ranked.length > 0 && <p className="px-2.5 pb-1 pt-1.5 text-[10.5px] font-medium uppercase tracking-wider text-fg-3">Top models</p>}
            {ranked.map((m, i) => row(m, i))}
            {others.length > 0 && <p className="px-2.5 pb-1 pt-3 text-[10.5px] font-medium uppercase tracking-wider text-fg-3">More models</p>}
            {others.map((m, i) => row(m, ranked.length + i))}
            {flat.length === 0 && (
              <p className="px-3 py-6 text-center text-[12.5px] text-fg-3">{models.length === 0 ? "Loading models…" : `No model matches “${query}”.`}</p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
