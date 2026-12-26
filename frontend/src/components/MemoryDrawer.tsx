import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { createPortal } from "react-dom";
import {
  addMemoryFact,
  compactConversation,
  deleteConversation,
  deleteMemoryFact,
  getConversation,
  getMemoryStats,
  listConversations,
  listMemoryFacts,
  renameConversation,
} from "../services/api";
import type {
  CompactionResult,
  ConversationDetail,
  ConversationSummary,
  MemoryFact,
  MemoryFactCategory,
  MemoryStats,
} from "../types/api";
import { Badge, type BadgeTone } from "./Badge";
import {
  CheckIcon,
  CloseIcon,
  PlusIcon,
  RefreshIcon,
  SearchIcon,
  TrashIcon,
} from "./Icons";

export interface MemoryDrawerProps {
  open: boolean;
  onClose: () => void;
  token: string;
  isReviewer: boolean;
  activeConversationId: string;
  refreshSignal: number;
  onSelectConversation: (detail: ConversationDetail) => void;
  onNewChat: () => void;
  onDeletedConversation: (id: string) => void;
  onCompacted?: (result: CompactionResult) => void;
  onFactsChanged?: (count: number) => void;
}

type DrawerTab = "chats" | "facts";

const FACT_CATEGORIES: MemoryFactCategory[] = [
  "fact",
  "preference",
  "equipment",
  "rule",
];

const CATEGORY_TONES: Record<MemoryFactCategory, BadgeTone> = {
  fact: "neutral",
  preference: "blue",
  equipment: "yellow",
  rule: "green",
};

const MAX_FACT_CHARS = 500;
const CONFIRM_TIMEOUT_MS = 4000;

function formatRelativeTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "—";
  const diffSec = Math.floor((Date.now() - ms) / 1000);
  if (diffSec < 45) return "just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  const date = new Date(ms);
  const months = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
  ];
  return `${months[date.getMonth()]} ${date.getDate()}`;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(1)} MB`;
}

function formatTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens < 1000) return `${Math.round(tokens)}`;
  if (tokens < 100_000) return `${(tokens / 1000).toFixed(1)}k`;
  return `${Math.round(tokens / 1000)}k`;
}

function getUtilizationBarColor(pct: number): string {
  if (pct >= 82) return "bg-[#dc2626]";
  if (pct >= 70) return "bg-[#d97706]";
  if (pct >= 55) return "bg-[#2563eb]";
  return "bg-[#16a34a]";
}

function isCompactedTier(tier: string): boolean {
  const normalized = (tier || "").trim().toLowerCase();
  if (!normalized) return false;
  return !["none", "raw", "full", "healthy", "normal", "ok"].includes(
    normalized,
  );
}

function getTierBadgeTone(tier: string): BadgeTone {
  const normalized = (tier || "").trim().toLowerCase();
  if (
    normalized.includes("crit") ||
    normalized.includes("aggr") ||
    normalized.includes("hard")
  ) {
    return "red";
  }
  if (
    normalized.includes("warn") ||
    normalized.includes("soft") ||
    normalized.includes("trim") ||
    normalized.includes("prune")
  ) {
    return "yellow";
  }
  if (normalized.includes("summ") || normalized.includes("compact")) {
    return "blue";
  }
  return "neutral";
}

function PencilIcon({ className = "w-3.5 h-3.5" }: { className?: string }) {
  return (
    <svg
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      viewBox="0 0 24 24"
      aria-hidden="true"
      className={className}
    >
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
    </svg>
  );
}

function CompactIcon({ className = "w-3.5 h-3.5" }: { className?: string }) {
  return (
    <svg
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      viewBox="0 0 24 24"
      aria-hidden="true"
      className={className}
    >
      <path d="M4 14h6v6M20 10h-6V4" />
      <path d="M14 10l6-6M4 20l6-6" />
    </svg>
  );
}

export function MemoryDrawer({
  open,
  onClose,
  token,
  isReviewer,
  activeConversationId,
  refreshSignal,
  onSelectConversation,
  onNewChat,
  onDeletedConversation,
  onCompacted,
  onFactsChanged,
}: MemoryDrawerProps) {
  const [tab, setTab] = useState<DrawerTab>("chats");
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [facts, setFacts] = useState<MemoryFact[]>([]);
  const [stats, setStats] = useState<MemoryStats | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState("");
  const [selectingId, setSelectingId] = useState<string | null>(null);
  const [compactingId, setCompactingId] = useState<string | null>(null);
  const [deletingChatId, setDeletingChatId] = useState<string | null>(null);
  const [confirmChatDeleteId, setConfirmChatDeleteId] = useState<string | null>(
    null,
  );

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState("");
  const [savingTitleId, setSavingTitleId] = useState<string | null>(null);
  const editInputRef = useRef<HTMLInputElement>(null);

  const [newFactText, setNewFactText] = useState("");
  const [newFactCategory, setNewFactCategory] =
    useState<MemoryFactCategory>("fact");
  const [addingFact, setAddingFact] = useState(false);
  const [deletingFactId, setDeletingFactId] = useState<string | null>(null);
  const [confirmFactDeleteId, setConfirmFactDeleteId] = useState<string | null>(
    null,
  );

  const confirmChatTimer = useRef<number | null>(null);
  const confirmFactTimer = useRef<number | null>(null);

  const clearConfirmChat = useCallback(() => {
    if (confirmChatTimer.current !== null) {
      window.clearTimeout(confirmChatTimer.current);
      confirmChatTimer.current = null;
    }
    setConfirmChatDeleteId(null);
  }, []);

  const clearConfirmFact = useCallback(() => {
    if (confirmFactTimer.current !== null) {
      window.clearTimeout(confirmFactTimer.current);
      confirmFactTimer.current = null;
    }
    setConfirmFactDeleteId(null);
  }, []);

  const loadAll = useCallback(async () => {
    if (!token) return;
    setLoading(true);
    setError(null);
    try {
      const [convRes, factsRes, statsRes] = await Promise.all([
        listConversations(token),
        listMemoryFacts(token),
        getMemoryStats(token),
      ]);
      const sorted = [...(convRes.conversations ?? [])].sort(
        (a, b) => (b.updated_at_ms || 0) - (a.updated_at_ms || 0),
      );
      setConversations(sorted);
      setFacts(factsRes.facts ?? []);
      setStats(statsRes);
      onFactsChanged?.((factsRes.facts ?? []).length);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to load memory store",
      );
    } finally {
      setLoading(false);
    }
  }, [token, onFactsChanged]);

  useEffect(() => {
    if (!open) {
      clearConfirmChat();
      clearConfirmFact();
      setEditingId(null);
      return;
    }
    void loadAll();
  }, [open, refreshSignal, loadAll, clearConfirmChat, clearConfirmFact]);

  useEffect(() => {
    if (editingId) {
      editInputRef.current?.focus();
      editInputRef.current?.select();
    }
  }, [editingId]);

  useEffect(() => {
    if (!open) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        if (editingId) {
          e.preventDefault();
          setEditingId(null);
          return;
        }
        e.preventDefault();
        onClose();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, editingId, onClose]);

  useEffect(() => {
    return () => {
      if (confirmChatTimer.current !== null) {
        window.clearTimeout(confirmChatTimer.current);
      }
      if (confirmFactTimer.current !== null) {
        window.clearTimeout(confirmFactTimer.current);
      }
    };
  }, []);

  const filteredConversations = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return conversations;
    return conversations.filter(
      (c) =>
        (c.title || "").toLowerCase().includes(q) ||
        c.id.toLowerCase().includes(q),
    );
  }, [conversations, searchQuery]);

  async function refreshStatsQuietly() {
    try {
      const next = await getMemoryStats(token);
      setStats(next);
    } catch {
      // keep existing stats snapshot
    }
  }

  async function handleSelectChat(id: string) {
    if (editingId === id || selectingId) return;
    setSelectingId(id);
    setError(null);
    try {
      const detail = await getConversation(token, id);
      onSelectConversation(detail);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to load conversation",
      );
    } finally {
      setSelectingId(null);
    }
  }

  function startRename(conv: ConversationSummary) {
    if (isReviewer) return;
    clearConfirmChat();
    setEditingId(conv.id);
    setEditingTitle(conv.title || "");
  }

  async function commitRename(id: string) {
    const trimmed = editingTitle.trim();
    if (!trimmed) {
      setEditingId(null);
      return;
    }
    setSavingTitleId(id);
    setError(null);
    try {
      const updated = await renameConversation(token, id, trimmed);
      setConversations((prev) =>
        prev.map((c) => (c.id === id ? { ...c, title: updated.title } : c)),
      );
      setEditingId(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Rename failed");
    } finally {
      setSavingTitleId(null);
    }
  }

  async function handleCompact(id: string) {
    if (isReviewer || compactingId) return;
    setCompactingId(id);
    setError(null);
    try {
      const result = await compactConversation(token, id);
      setConversations((prev) =>
        prev.map((c) =>
          c.id === id
            ? {
                ...c,
                approx_tokens: result.tokens_after,
                budget_tokens: result.budget_tokens,
                utilization_pct: result.utilization_pct,
                compaction_tier: result.tier,
                message_count: result.messages_after,
                updated_at_ms: Date.now(),
              }
            : c,
        ),
      );
      onCompacted?.(result);
      void refreshStatsQuietly();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Compaction failed");
    } finally {
      setCompactingId(null);
    }
  }

  async function handleDeleteChatClick(id: string) {
    if (isReviewer || deletingChatId) return;
    if (confirmChatDeleteId !== id) {
      clearConfirmChat();
      setConfirmChatDeleteId(id);
      confirmChatTimer.current = window.setTimeout(() => {
        setConfirmChatDeleteId((curr) => (curr === id ? null : curr));
        confirmChatTimer.current = null;
      }, CONFIRM_TIMEOUT_MS);
      return;
    }

    clearConfirmChat();
    setDeletingChatId(id);
    setError(null);
    try {
      await deleteConversation(token, id);
      setConversations((prev) => prev.filter((c) => c.id !== id));
      onDeletedConversation(id);
      void refreshStatsQuietly();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Delete failed");
    } finally {
      setDeletingChatId(null);
    }
  }

  async function handleAddFact(e: FormEvent) {
    e.preventDefault();
    const content = newFactText.trim();
    if (isReviewer || !content || addingFact) return;
    setAddingFact(true);
    setError(null);
    try {
      const created = await addMemoryFact(token, content, newFactCategory);
      setFacts((prev) => {
        const next = [created, ...prev];
        onFactsChanged?.(next.length);
        return next;
      });
      setNewFactText("");
      void refreshStatsQuietly();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to pin fact");
    } finally {
      setAddingFact(false);
    }
  }

  async function handleDeleteFactClick(id: string) {
    if (isReviewer || deletingFactId) return;
    if (confirmFactDeleteId !== id) {
      clearConfirmFact();
      setConfirmFactDeleteId(id);
      confirmFactTimer.current = window.setTimeout(() => {
        setConfirmFactDeleteId((curr) => (curr === id ? null : curr));
        confirmFactTimer.current = null;
      }, CONFIRM_TIMEOUT_MS);
      return;
    }

    clearConfirmFact();
    setDeletingFactId(id);
    setError(null);
    try {
      await deleteMemoryFact(token, id);
      setFacts((prev) => {
        const next = prev.filter((f) => f.id !== id);
        onFactsChanged?.(next.length);
        return next;
      });
      void refreshStatsQuietly();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to delete fact");
    } finally {
      setDeletingFactId(null);
    }
  }

  if (!open) return null;

  const chatCount = stats?.conversation_count ?? conversations.length;
  const factCount = stats?.fact_count ?? facts.length;
  const diskLabel = formatBytes(stats?.disk_bytes ?? 0);

  return createPortal(
    <div
      className="animate-fade fixed inset-0 z-50 flex justify-end bg-[#09090b]/20 backdrop-blur-[1px]"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="Memory drawer"
    >
      <aside
        className="animate-drawer-in-right flex h-full w-[min(380px,92vw)] flex-col border-l border-[#e4e4e7] bg-white shadow-[-16px_0_40px_-14px_rgba(9,9,11,0.18),0_4px_12px_-4px_rgba(9,9,11,0.08)]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <header className="flex h-[52px] shrink-0 items-center justify-between gap-2 border-b border-[#e4e4e7] px-3.5">
          <div className="flex min-w-0 items-center gap-2">
            <h2 className="text-[14px] font-semibold tracking-[-0.02em] text-[#09090b]">
              Memory
            </h2>
            <span className="font-mono-data truncate rounded-md border border-[#e4e4e7] bg-[#f6f6f7] px-1.5 py-[2px] text-[10.5px] text-[#52525b]">
              {chatCount} {chatCount === 1 ? "chat" : "chats"} · {factCount}{" "}
              {factCount === 1 ? "fact" : "facts"} · {diskLabel}
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={onNewChat}
              className="btn-secondary btn-press inline-flex h-7 items-center gap-1 px-2 text-[11.5px] font-medium"
            >
              <PlusIcon className="h-3.5 w-3.5" />
              New
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close memory drawer"
              className="btn-ghost btn-press flex h-7 w-7 items-center justify-center"
            >
              <CloseIcon className="h-4 w-4" />
            </button>
          </div>
        </header>

        {/* Segmented tabs */}
        <div className="shrink-0 border-b border-[#e4e4e7] px-3.5 py-2">
          <div
            role="tablist"
            aria-label="Memory sections"
            className="grid grid-cols-2 rounded-lg border border-[#e4e4e7] bg-[#f1f1f3] p-0.5"
          >
            <button
              type="button"
              role="tab"
              aria-selected={tab === "chats"}
              onClick={() => setTab("chats")}
              className={`flex items-center justify-center gap-1.5 rounded-[6px] px-2.5 py-1 text-[12px] font-medium transition-all ${
                tab === "chats"
                  ? "bg-white text-[#09090b] shadow-[0_1px_2px_rgba(9,9,11,0.08)]"
                  : "text-[#52525b] hover:text-[#09090b]"
              }`}
            >
              <span>Chats</span>
              <span className="font-mono-data text-[10.5px] text-[#71717a]">
                {conversations.length}
              </span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "facts"}
              onClick={() => setTab("facts")}
              className={`flex items-center justify-center gap-1.5 rounded-[6px] px-2.5 py-1 text-[12px] font-medium transition-all ${
                tab === "facts"
                  ? "bg-white text-[#09090b] shadow-[0_1px_2px_rgba(9,9,11,0.08)]"
                  : "text-[#52525b] hover:text-[#09090b]"
              }`}
            >
              <span>Pinned Facts</span>
              <span className="font-mono-data text-[10.5px] text-[#71717a]">
                {facts.length}
              </span>
            </button>
          </div>
        </div>

        {/* Inline error banner */}
        {error && (
          <div className="mx-3.5 mt-2.5 flex items-start justify-between gap-2 rounded-lg border border-[var(--pastel-red-border)] bg-[var(--pastel-red-bg)] px-2.5 py-2 text-[11.5px] text-[var(--pastel-red-ink)]">
            <span className="min-w-0 break-words">{error}</span>
            <button
              type="button"
              onClick={() => setError(null)}
              aria-label="Dismiss error"
              className="shrink-0 rounded p-0.5 opacity-75 hover:opacity-100"
            >
              <CloseIcon className="h-3 w-3" />
            </button>
          </div>
        )}

        {/* Body */}
        {tab === "chats" ? (
          <div className="flex min-h-0 flex-1 flex-col">
            {/* Search */}
            <div className="shrink-0 px-3.5 pt-2.5 pb-2">
              <div className="relative flex items-center">
                <SearchIcon className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-[#71717a]" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Filter by title or ID..."
                  aria-label="Search conversations"
                  className="input-archival h-8 w-full pr-7 pl-8 text-[12.5px]"
                />
                {searchQuery && (
                  <button
                    type="button"
                    onClick={() => setSearchQuery("")}
                    aria-label="Clear search"
                    className="absolute right-2 rounded p-0.5 text-[#71717a] hover:text-[#09090b]"
                  >
                    <CloseIcon className="h-3 w-3" />
                  </button>
                )}
              </div>
            </div>

            {/* Conversation list */}
            <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2.5">
              {loading && conversations.length === 0 ? (
                <div className="space-y-1.5 px-1.5 pt-1">
                  {[0, 1, 2].map((i) => (
                    <div
                      key={i}
                      className="animate-shimmer h-[62px] rounded-lg border border-[#e4e4e7]"
                    />
                  ))}
                </div>
              ) : filteredConversations.length === 0 ? (
                <div className="px-4 py-12 text-center text-[12.5px] text-[#71717a]">
                  {searchQuery.trim()
                    ? "No matching conversations"
                    : "No saved conversations"}
                </div>
              ) : (
                <ul className="space-y-1">
                  {filteredConversations.map((conv) => {
                    const isActive = conv.id === activeConversationId;
                    const isEditing = editingId === conv.id;
                    const isConfirmingDelete = confirmChatDeleteId === conv.id;
                    const isBusyCompact = compactingId === conv.id;
                    const isBusyDelete = deletingChatId === conv.id;
                    const isSelecting = selectingId === conv.id;
                    const pct = Math.max(
                      0,
                      Math.min(100, Math.round(conv.utilization_pct || 0)),
                    );
                    const showTier = isCompactedTier(conv.compaction_tier);

                    return (
                      <li
                        key={conv.id}
                        className={`group relative rounded-lg px-2.5 py-2 transition-colors ${
                          isActive
                            ? "bg-[#f1f1f3] shadow-[inset_0_0_0_1px_rgba(9,9,11,0.08)]"
                            : "hover:bg-[#f6f6f7]"
                        }`}
                      >
                        {isActive && (
                          <span
                            aria-hidden="true"
                            className="absolute top-2 bottom-2 left-0 w-[2.5px] rounded-full bg-[#09090b]"
                          />
                        )}

                        {isEditing ? (
                          <form
                            onSubmit={(e) => {
                              e.preventDefault();
                              void commitRename(conv.id);
                            }}
                            className="flex items-center gap-1"
                          >
                            <input
                              ref={editInputRef}
                              type="text"
                              value={editingTitle}
                              onChange={(e) => setEditingTitle(e.target.value)}
                              disabled={savingTitleId === conv.id}
                              aria-label="Rename conversation"
                              className="input-archival h-7 min-w-0 flex-1 px-2 text-[12.5px] font-medium"
                            />
                            <button
                              type="submit"
                              disabled={
                                savingTitleId === conv.id ||
                                !editingTitle.trim()
                              }
                              aria-label="Save title"
                              className="btn-primary btn-press flex h-7 w-7 shrink-0 items-center justify-center"
                            >
                              <CheckIcon className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => setEditingId(null)}
                              aria-label="Cancel rename"
                              className="btn-ghost btn-press flex h-7 w-7 shrink-0 items-center justify-center"
                            >
                              <CloseIcon className="h-3.5 w-3.5" />
                            </button>
                          </form>
                        ) : (
                          <div className="flex items-start justify-between gap-2">
                            <button
                              type="button"
                              onClick={() => void handleSelectChat(conv.id)}
                              disabled={isSelecting}
                              className="min-w-0 flex-1 text-left focus-visible:outline-none"
                            >
                              <div className="flex items-center gap-1.5">
                                <span
                                  className={`truncate text-[12.5px] font-medium ${
                                    isActive
                                      ? "text-[#09090b]"
                                      : "text-[#27272a]"
                                  }`}
                                >
                                  {conv.title || "Untitled chat"}
                                </span>
                                {isSelecting && (
                                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#09090b] animate-soft-pulse" />
                                )}
                              </div>
                            </button>

                            {!isReviewer && (
                              <div className="flex shrink-0 items-center gap-0.5">
                                <button
                                  type="button"
                                  title="Rename"
                                  aria-label={`Rename ${conv.title || conv.id}`}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    startRename(conv);
                                  }}
                                  className="btn-ghost btn-press flex h-6 w-6 items-center justify-center opacity-70 hover:opacity-100"
                                >
                                  <PencilIcon className="h-3 w-3" />
                                </button>
                                <button
                                  type="button"
                                  title="Compact context"
                                  aria-label={`Compact ${conv.title || conv.id}`}
                                  disabled={isBusyCompact}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void handleCompact(conv.id);
                                  }}
                                  className="btn-ghost btn-press flex h-6 w-6 items-center justify-center opacity-70 hover:opacity-100 disabled:opacity-35"
                                >
                                  <CompactIcon
                                    className={`h-3 w-3 ${
                                      isBusyCompact ? "animate-soft-pulse" : ""
                                    }`}
                                  />
                                </button>
                                <button
                                  type="button"
                                  title={
                                    isConfirmingDelete
                                      ? "Click again to delete"
                                      : "Delete"
                                  }
                                  aria-label={
                                    isConfirmingDelete
                                      ? `Confirm delete ${conv.title || conv.id}`
                                      : `Delete ${conv.title || conv.id}`
                                  }
                                  disabled={isBusyDelete}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void handleDeleteChatClick(conv.id);
                                  }}
                                  className={`btn-press flex h-6 items-center justify-center rounded-md border text-[10.5px] font-medium transition-colors ${
                                    isConfirmingDelete
                                      ? "border-[var(--pastel-red-border)] bg-[var(--pastel-red-bg)] px-1.5 text-[var(--pastel-red-ink)]"
                                      : "w-6 border-transparent text-[#52525b] opacity-70 hover:bg-[#ececef] hover:text-[#991b1b] hover:opacity-100"
                                  }`}
                                >
                                  {isConfirmingDelete ? (
                                    "Confirm"
                                  ) : (
                                    <TrashIcon className="h-3 w-3" />
                                  )}
                                </button>
                              </div>
                            )}
                          </div>
                        )}

                        {/* Metadata & utilization */}
                        <div className="mt-1.5 flex items-center justify-between gap-2 text-[11px] text-[#71717a]">
                          <div className="flex min-w-0 items-center gap-1.5">
                            <span className="font-mono-data shrink-0">
                              {formatRelativeTime(conv.updated_at_ms)}
                            </span>
                            <span aria-hidden="true" className="text-[#d4d4d8]">
                              ·
                            </span>
                            <span className="font-mono-data shrink-0">
                              {conv.message_count} msg
                            </span>
                            {showTier && (
                              <Badge
                                tone={getTierBadgeTone(conv.compaction_tier)}
                                size="sm"
                                className="py-0 text-[10px]"
                              >
                                {conv.compaction_tier}
                              </Badge>
                            )}
                          </div>
                          <span className="font-mono-data shrink-0 text-[10.5px] text-[#52525b]">
                            {pct}%
                          </span>
                        </div>

                        <div
                          className="mt-1 h-[3px] w-full overflow-hidden rounded-full bg-[#e4e4e7]"
                          title={`${formatTokens(conv.approx_tokens)} / ${formatTokens(conv.budget_tokens)} tokens (${pct}%)`}
                        >
                          <div
                            className={`h-full rounded-full transition-all duration-200 ${getUtilizationBarColor(
                              pct,
                            )}`}
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col">
            {/* Compact note */}
            <div className="shrink-0 border-b border-[#e4e4e7] bg-[#fafafa] px-3.5 py-2 text-[11.5px] text-[#52525b]">
              Injected into every local chat &amp; agent prompt.
            </div>

            {/* Add fact form */}
            <form
              onSubmit={(e) => void handleAddFact(e)}
              className="shrink-0 space-y-2 border-b border-[#e4e4e7] px-3.5 py-3"
            >
              <textarea
                value={newFactText}
                onChange={(e) =>
                  setNewFactText(e.target.value.slice(0, MAX_FACT_CHARS))
                }
                disabled={isReviewer || addingFact}
                rows={2}
                maxLength={MAX_FACT_CHARS}
                placeholder={
                  isReviewer
                    ? "Read-only reviewer role"
                    : "Pin a durable fact, unit, rule, or preference..."
                }
                aria-label="New pinned memory fact"
                className="input-archival w-full resize-none px-2.5 py-1.5 text-[12.5px] leading-snug"
              />
              <div className="flex items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1">
                  {FACT_CATEGORIES.map((cat) => {
                    const selected = newFactCategory === cat;
                    return (
                      <button
                        key={cat}
                        type="button"
                        disabled={isReviewer}
                        onClick={() => setNewFactCategory(cat)}
                        className={`btn-press rounded-md border px-2 py-0.5 text-[11px] font-medium capitalize transition-colors disabled:opacity-50 ${
                          selected
                            ? "border-[#09090b] bg-[#09090b] text-white"
                            : "border-[#e4e4e7] bg-white text-[#52525b] hover:border-[#d4d4d8] hover:text-[#09090b]"
                        }`}
                      >
                        {cat}
                      </button>
                    );
                  })}
                </div>
                <button
                  type="submit"
                  disabled={isReviewer || addingFact || !newFactText.trim()}
                  className="btn-primary btn-press inline-flex h-7 shrink-0 items-center px-2.5 text-[11.5px] font-medium"
                >
                  {addingFact ? "Pinning..." : "Pin"}
                </button>
              </div>
              {newFactText.length > MAX_FACT_CHARS - 80 && (
                <div className="font-mono-data text-right text-[10px] text-[#71717a]">
                  {newFactText.length}/{MAX_FACT_CHARS}
                </div>
              )}
            </form>

            {/* Fact list */}
            <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2.5">
              {loading && facts.length === 0 ? (
                <div className="space-y-1.5">
                  {[0, 1].map((i) => (
                    <div
                      key={i}
                      className="animate-shimmer h-[54px] rounded-lg border border-[#e4e4e7]"
                    />
                  ))}
                </div>
              ) : facts.length === 0 ? (
                <div className="px-4 py-10 text-center text-[12.5px] text-[#71717a]">
                  No pinned facts
                </div>
              ) : (
                <ul className="space-y-1.5">
                  {facts.map((fact) => {
                    const isConfirming = confirmFactDeleteId === fact.id;
                    const isDeleting = deletingFactId === fact.id;
                    return (
                      <li
                        key={fact.id}
                        className="rounded-lg border border-[#e4e4e7] bg-white px-2.5 py-2 shadow-[0_1px_2px_rgba(9,9,11,0.03)]"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="flex items-center gap-1.5">
                            <Badge
                              tone={CATEGORY_TONES[fact.category] ?? "neutral"}
                              size="sm"
                              className="capitalize"
                            >
                              {fact.category}
                            </Badge>
                            <span className="font-mono-data text-[10.5px] text-[#71717a]">
                              {formatRelativeTime(fact.created_at_ms)}
                            </span>
                          </div>
                          {!isReviewer && (
                            <button
                              type="button"
                              title={
                                isConfirming
                                  ? "Click again to delete"
                                  : "Delete fact"
                              }
                              aria-label={
                                isConfirming
                                  ? "Confirm delete fact"
                                  : "Delete fact"
                              }
                              disabled={isDeleting}
                              onClick={() =>
                                void handleDeleteFactClick(fact.id)
                              }
                              className={`btn-press flex h-5 items-center justify-center rounded border text-[10.5px] font-medium transition-colors ${
                                isConfirming
                                  ? "border-[var(--pastel-red-border)] bg-[var(--pastel-red-bg)] px-1.5 text-[var(--pastel-red-ink)]"
                                  : "w-5 border-transparent text-[#71717a] hover:bg-[#f1f1f3] hover:text-[#991b1b]"
                              }`}
                            >
                              {isConfirming ? (
                                "Confirm"
                              ) : (
                                <TrashIcon className="h-3 w-3" />
                              )}
                            </button>
                          )}
                        </div>
                        <p className="mt-1.5 break-words text-[12.5px] leading-[1.45] text-[#27272a]">
                          {fact.content}
                        </p>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>
        )}

        {/* Footer */}
        <footer className="flex shrink-0 items-center justify-between gap-2 border-t border-[#e4e4e7] bg-[#f6f6f7] px-3.5 py-2 text-[11px] text-[#52525b]">
          <div className="font-mono-data flex min-w-0 items-center gap-2 truncate tabular-nums">
            <span title="Total disk usage">{diskLabel}</span>
            <span aria-hidden="true" className="text-[#d4d4d8]">
              ·
            </span>
            <span title="Total tokens across saved chats">
              {formatTokens(stats?.total_tokens ?? 0)} tok
            </span>
            <span aria-hidden="true" className="text-[#d4d4d8]">
              ·
            </span>
            <span title="Default per-chat budget ceiling">
              {formatTokens(stats?.budget_tokens ?? 0)} max
            </span>
          </div>
          <button
            type="button"
            onClick={() => void loadAll()}
            disabled={loading}
            className="btn-ghost btn-press inline-flex shrink-0 items-center gap-1 px-1.5 py-0.5 text-[11px] font-medium"
          >
            <RefreshIcon
              className={`h-3 w-3 ${loading ? "animate-spin" : ""}`}
            />
            Refresh
          </button>
        </footer>
      </aside>
    </div>,
    document.body,
  );
}
