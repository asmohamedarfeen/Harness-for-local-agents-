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
  group: "Navigate" | "Actions";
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

const GROUP_ORDER: Array<CommandItem["group"]> = ["Navigate", "Actions"];

function renderHighlighted(text: string, query: string): ReactNode {
  const q = query.trim();
  if (!q) return text;
  const idx = text.toLowerCase().indexOf(q.toLowerCase());
  if (idx === -1) return text;
  return (
    <>
      {text.slice(0, idx)}
      <mark className="rounded-[3px] bg-[#fde68a]/65 px-0.5 text-[#09090b]">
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
        label: "Workbench",
        hint: "1",
        group: "Navigate",
        icon: WorkbenchIcon,
        action: () => onNavigate("workbench"),
      },
      {
        id: "nav-knowledge",
        label: "Knowledge",
        hint: "2",
        group: "Navigate",
        icon: KnowledgeIcon,
        action: () => onNavigate("knowledge"),
      },
      {
        id: "nav-ocr",
        label: "OCR Studio",
        hint: "3",
        group: "Navigate",
        icon: ScanIcon,
        action: () => onNavigate("ocr"),
      },
      {
        id: "nav-sandbox",
        label: "Sandbox",
        hint: "4",
        group: "Navigate",
        icon: SandboxIcon,
        action: () => onNavigate("sandbox"),
      },
      {
        id: "nav-models",
        label: "Models",
        hint: "5",
        group: "Navigate",
        icon: ModelsIcon,
        action: () => onNavigate("models"),
      },
      {
        id: "nav-audit",
        label: "Audit",
        hint: "6",
        group: "Navigate",
        icon: AuditIcon,
        action: () => onNavigate("audit"),
      },
      {
        id: "action-refresh",
        label: "Refresh status",
        hint: "R",
        group: "Actions",
        icon: RefreshIcon,
        action: onRefresh,
      },
      {
        id: "action-signout",
        label: "Sign out",
        hint: "Exit",
        group: "Actions",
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
      className="animate-fade fixed inset-0 z-50 flex items-start justify-center bg-[#09090b]/28 px-4 pt-[14vh] backdrop-blur-[2px]"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="Command palette"
    >
      <div
        className="surface-elevated animate-enter w-full max-w-[460px] overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2.5 border-b border-[#e4e4e7] bg-white px-3.5 py-3">
          <SearchIcon className="h-4 w-4 shrink-0 text-[#71717a]" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIndex(0);
            }}
            placeholder="Jump to view or run action..."
            aria-label="Search commands"
            className="w-full bg-transparent text-[13.5px] text-[#09090b] placeholder-[#71717a] outline-none"
          />
          <kbd className="kbd-key shrink-0">ESC</kbd>
        </div>

        <div
          ref={listRef}
          role="listbox"
          aria-label="Available commands"
          className="max-h-[340px] overflow-y-auto p-1.5"
        >
          {filtered.length === 0 ? (
            <div className="px-3 py-9 text-center text-[12.5px] text-[#71717a]">
              No matching commands
            </div>
          ) : (
            <div className="space-y-2.5">
              {grouped.map(({ group, items: groupItems }) => (
                <div key={group}>
                  <div className="px-2.5 pt-1 pb-1 text-[10.5px] font-semibold tracking-[0.04em] text-[#71717a] uppercase">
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
                          className={`relative flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[13px] transition-colors ${
                            isActive
                              ? "bg-[#f1f1f3] text-[#09090b] shadow-[inset_0_0_0_1px_rgba(9,9,11,0.05)]"
                              : "text-[#27272a] hover:bg-[#f6f6f7]"
                          }`}
                        >
                          {isActive && (
                            <span
                              aria-hidden="true"
                              className="absolute top-1.5 bottom-1.5 left-0 w-[2.5px] rounded-full bg-[#09090b]"
                            />
                          )}
                          <span className="flex min-w-0 items-center gap-2.5">
                            <span
                              className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md border transition-colors ${
                                isActive
                                  ? "border-[#d4d4d8] bg-white text-[#09090b] shadow-[0_1px_1px_rgba(9,9,11,0.04)]"
                                  : "border-[#e4e4e7] bg-[#fafafa] text-[#71717a]"
                              }`}
                            >
                              <Icon className="h-3.5 w-3.5" />
                            </span>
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

        <div className="flex items-center justify-between border-t border-[#e4e4e7] bg-[#f6f6f7] px-3.5 py-2 text-[11px] text-[#71717a]">
          <div className="flex items-center gap-3">
            <span className="inline-flex items-center gap-1.5">
              <kbd className="kbd-key">↑↓</kbd>
              <span>Navigate</span>
            </span>
            <span className="inline-flex items-center gap-1.5">
              <kbd className="kbd-key">↵</kbd>
              <span>Select</span>
            </span>
          </div>
          <span className="font-mono-data text-[10.5px] text-[#71717a]">
            {filtered.length} {filtered.length === 1 ? "item" : "items"}
          </span>
        </div>
      </div>
    </div>
  );
}
