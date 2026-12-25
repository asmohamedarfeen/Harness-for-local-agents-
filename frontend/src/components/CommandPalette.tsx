import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { AppView } from "../types/api";
import {
  AuditIcon,
  KnowledgeIcon,
  LogoutIcon,
  ModelsIcon,
  RefreshIcon,
  SandboxIcon,
  ScanIcon,
  SearchIcon,
  WorkbenchIcon,
} from "./Icons";

interface CommandItem {
  id: string;
  label: string;
  hint: string;
  group: "Navigate" | "Actions" | "Session";
  icon: typeof WorkbenchIcon;
  action: () => void;
}

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  onNavigate: (view: AppView) => void;
  onRefresh: () => void;
  onSignOut: () => void;
}

const GROUP_ORDER: Array<CommandItem["group"]> = [
  "Navigate",
  "Actions",
  "Session",
];

function renderHighlighted(text: string, query: string): ReactNode {
  const q = query.trim();
  if (!q) return text;
  const idx = text.toLowerCase().indexOf(q.toLowerCase());
  if (idx === -1) return text;
  return (
    <>
      {text.slice(0, idx)}
      <mark className="rounded-[3px] bg-[#f8f0da] px-0.5 text-[#141310]">
        {text.slice(idx, idx + q.length)}
      </mark>
      {text.slice(idx + q.length)}
    </>
  );
}

export function CommandPalette({
  open,
  onClose,
  onNavigate,
  onRefresh,
  onSignOut,
}: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const items: CommandItem[] = useMemo(
    () => [
      {
        id: "nav-workbench",
        label: "Go to Workbench",
        hint: "1",
        group: "Navigate",
        icon: WorkbenchIcon,
        action: () => onNavigate("workbench"),
      },
      {
        id: "nav-knowledge",
        label: "Go to Knowledge Base (RAG)",
        hint: "2",
        group: "Navigate",
        icon: KnowledgeIcon,
        action: () => onNavigate("knowledge"),
      },
      {
        id: "nav-ocr",
        label: "Go to OCR & P&ID Studio",
        hint: "3",
        group: "Navigate",
        icon: ScanIcon,
        action: () => onNavigate("ocr"),
      },
      {
        id: "nav-sandbox",
        label: "Go to Sandbox & Deliverables",
        hint: "4",
        group: "Navigate",
        icon: SandboxIcon,
        action: () => onNavigate("sandbox"),
      },
      {
        id: "nav-models",
        label: "Go to Models & Hardware",
        hint: "5",
        group: "Navigate",
        icon: ModelsIcon,
        action: () => onNavigate("models"),
      },
      {
        id: "nav-audit",
        label: "Go to Audit Ledger",
        hint: "6",
        group: "Navigate",
        icon: AuditIcon,
        action: () => onNavigate("audit"),
      },
      {
        id: "action-refresh",
        label: "Refresh daemon status",
        hint: "R",
        group: "Actions",
        icon: RefreshIcon,
        action: onRefresh,
      },
      {
        id: "action-signout",
        label: "Sign out of session",
        hint: "Exit",
        group: "Session",
        icon: LogoutIcon,
        action: onSignOut,
      },
    ],
    [onNavigate, onRefresh, onSignOut],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (item) =>
        item.label.toLowerCase().includes(q) ||
        item.group.toLowerCase().includes(q) ||
        item.hint.toLowerCase() === q,
    );
  }, [items, query]);

  const grouped = useMemo(() => {
    let flatIndex = 0;
    return GROUP_ORDER.map((group) => {
      const groupItems = filtered
        .filter((item) => item.group === group)
        .map((item) => ({ item, index: flatIndex++ }));
      return { group, items: groupItems };
    }).filter((entry) => entry.items.length > 0);
  }, [filtered]);

  useEffect(() => {
    if (open) {
      setQuery("");
      setActiveIndex(0);
      inputRef.current?.focus();
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const activeEl = listRef.current?.querySelector<HTMLElement>(
      `[data-cmd-index="${activeIndex}"]`,
    );
    activeEl?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, open]);

  useEffect(() => {
    if (!open) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        setActiveIndex((prev) => (prev + 1) % Math.max(1, filtered.length));
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setActiveIndex(
          (prev) =>
            (prev - 1 + Math.max(1, filtered.length)) %
            Math.max(1, filtered.length),
        );
      } else if (e.key === "Enter" && filtered[activeIndex]) {
        e.preventDefault();
        filtered[activeIndex].action();
        onClose();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, filtered, activeIndex, onClose]);

  if (!open) return null;

  return (
    <div
      className="animate-fade fixed inset-0 z-50 flex items-start justify-center bg-[#141310]/20 px-4 pt-[15vh] backdrop-blur-[2px]"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="Command palette"
    >
      <div
        className="surface-elevated animate-enter w-full max-w-[520px] overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-3 border-b border-[#e4e1d8] px-4 py-3.5">
          <SearchIcon className="h-4 w-4 shrink-0 text-[#6f6b61]" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIndex(0);
            }}
            placeholder="Jump to workspace or run action..."
            aria-label="Search commands"
            className="w-full bg-transparent text-[14px] text-[#141310] placeholder-[#6f6b61] outline-none"
          />
          <kbd className="kbd-key shrink-0">ESC</kbd>
        </div>

        <div
          ref={listRef}
          role="listbox"
          aria-label="Available commands"
          className="max-h-[430px] overflow-y-auto px-2 py-2"
        >
          {filtered.length === 0 ? (
            <div className="px-3 py-10 text-center">
              <p className="text-[13px] font-medium text-[#2d2b26]">
                No matching commands
              </p>
              <p className="mt-1 text-[12px] text-[#6f6b61]">
                Try searching for Workbench, OCR, RAG, Sandbox, Models, or Audit.
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              {grouped.map(({ group, items: groupItems }) => (
                <div key={group}>
                  <div className="px-2.5 pb-1 text-[10px] font-medium uppercase tracking-[0.09em] text-[#6f6b61]">
                    {group}
                  </div>
                  <div className="space-y-0.5">
                    {groupItems.map(({ item, index }) => {
                      const Icon = item.icon;
                      const isActive = index === activeIndex;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          role="option"
                          aria-selected={isActive}
                          data-cmd-index={index}
                          onMouseEnter={() => setActiveIndex(index)}
                          onClick={() => {
                            item.action();
                            onClose();
                          }}
                          className={`btn-press flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-left text-[13px] ${
                            isActive
                              ? "bg-[#f2f0ea] text-[#141310]"
                              : "text-[#2d2b26] hover:bg-[#f2f0ea]/70"
                          }`}
                        >
                          <span className="flex min-w-0 items-center gap-2.5">
                            <Icon
                              className={`h-4 w-4 shrink-0 ${
                                isActive ? "text-[#141310]" : "text-[#6f6b61]"
                              }`}
                            />
                            <span className="truncate font-medium">
                              {renderHighlighted(item.label, query)}
                            </span>
                          </span>
                          <kbd className="kbd-key ml-3 shrink-0">
                            {item.hint}
                          </kbd>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#e4e1d8] bg-[#f8f7f3] px-4 py-2 text-[11px] text-[#5c5950]">
          <div className="flex items-center gap-3">
            <span className="inline-flex items-center gap-1">
              <kbd className="kbd-key">↑</kbd>
              <kbd className="kbd-key">↓</kbd>
              <span className="ml-0.5">Navigate</span>
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className="kbd-key">↵</kbd>
              <span className="ml-0.5">Select</span>
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className="kbd-key">ESC</kbd>
              <span className="ml-0.5">Close</span>
            </span>
          </div>
          <span className="font-mono-data text-[10px] text-[#6f6b61]">
            {filtered.length} {filtered.length === 1 ? "item" : "items"}
          </span>
        </div>
      </div>
    </div>
  );
}
