import { useEffect, useMemo, useRef, useState } from "react";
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
  group: string;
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
        hint: "4",
        group: "Navigate",
        icon: ModelsIcon,
        action: () => onNavigate("models"),
      },
      {
        id: "nav-audit",
        label: "Go to Audit Ledger",
        hint: "5",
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
        item.group.toLowerCase().includes(q),
    );
  }, [items, query]);

  useEffect(() => {
    if (open) {
      setQuery("");
      setActiveIndex(0);
      inputRef.current?.focus();
    }
  }, [open]);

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
          (prev) => (prev - 1 + Math.max(1, filtered.length)) % Math.max(1, filtered.length),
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
      className="fixed inset-0 z-50 flex items-start justify-center bg-[#111111]/20 pt-[16vh] px-4"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="Command palette"
    >
      <div
        className="w-full max-w-lg overflow-hidden rounded-xl border border-[#e3e2dd] bg-white"
        style={{ boxShadow: "0 12px 32px rgba(17, 17, 17, 0.08)" }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-3 border-b border-[#eaeaea] px-4 py-3">
          <SearchIcon className="h-4 w-4 text-[#787774]" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIndex(0);
            }}
            placeholder="Jump to view or run action..."
            className="w-full bg-transparent text-[14px] text-[#111111] placeholder-[#9b9a97] outline-none"
          />
          <kbd className="kbd-key">ESC</kbd>
        </div>

        <div className="max-h-72 overflow-y-auto p-1.5">
          {filtered.length === 0 ? (
            <div className="px-3 py-8 text-center text-[13px] text-[#787774]">
              No matching commands
            </div>
          ) : (
            filtered.map((item, idx) => {
              const Icon = item.icon;
              const isActive = idx === activeIndex;
              return (
                <button
                  key={item.id}
                  type="button"
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => {
                    item.action();
                    onClose();
                  }}
                  className={`flex w-full items-center justify-between rounded-lg px-3 py-2 text-left text-[13px] ${
                    isActive
                      ? "bg-[#f4f3ef] text-[#111111]"
                      : "text-[#2f3437] hover:bg-[#f4f3ef]"
                  }`}
                >
                  <span className="flex items-center gap-2.5">
                    <Icon className="h-4 w-4 text-[#787774]" />
                    <span>{item.label}</span>
                  </span>
                  <kbd className="kbd-key">{item.hint}</kbd>
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
