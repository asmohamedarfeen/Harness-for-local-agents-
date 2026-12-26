import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { KbCitation } from "../types/api";
import { Badge, type BadgeTone } from "./Badge";
import {
  CheckIcon,
  CloseIcon,
  CopyIcon,
  ExternalArrowIcon,
  FileTextIcon,
  KnowledgeIcon,
  ShieldIcon,
} from "./Icons";

export interface CitationDrawerProps {
  open: boolean;
  citation: KbCitation | null;
  loading?: boolean;
  error?: string | null;
  query?: string;
  onClose: () => void;
  onOpenKnowledgeBase?: (documentId: string) => void;
}

type CopyField = "excerpt" | "document_id" | "chunk_id" | "sha256" | null;

const COPY_RESET_MS = 1800;

function getClassificationTone(classification?: string): BadgeTone {
  const normalized = (classification || "").trim().toLowerCase();
  if (normalized === "public") return "green";
  if (normalized === "internal") return "blue";
  if (normalized === "confidential") return "yellow";
  if (normalized === "restricted") return "red";
  return "neutral";
}

function formatScore(value: number | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  return value.toFixed(4);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractHighlightTerms(query?: string): string[] {
  if (!query) return [];
  const raw = query
    .split(/[\s,;:/\\()[\]{}"'?!]+/)
    .map((term) => term.trim())
    .filter((term) => term.length >= 2);
  const unique = Array.from(new Set(raw.map((t) => t.toLowerCase())));
  return unique
    .sort((a, b) => b.length - a.length)
    .slice(0, 12);
}

function renderHighlightedText(text: string, query?: string): ReactNode {
  const terms = extractHighlightTerms(query);
  if (!text || terms.length === 0) return text;

  const pattern = new RegExp(`(${terms.map(escapeRegExp).join("|")})`, "gi");
  const lowerSet = new Set(terms);
  const parts = text.split(pattern);

  return parts.map((part, idx) =>
    lowerSet.has(part.toLowerCase()) ? (
      <mark
        key={`${idx}-${part}`}
        className="rounded-[3px] bg-[var(--pastel-yellow-bg)] px-[2px] text-[var(--pastel-yellow-ink)] shadow-[inset_0_0_0_1px_var(--pastel-yellow-border)]"
      >
        {part}
      </mark>
    ) : (
      <span key={idx}>{part}</span>
    ),
  );
}

async function writeClipboardText(value: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch {
      // fall through to textarea fallback
    }
  }
  if (typeof document === "undefined") return false;
  const textarea = document.createElement("textarea");
  textarea.value = value;
  textarea.setAttribute("readonly", "true");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  textarea.style.pointerEvents = "none";
  document.body.appendChild(textarea);
  textarea.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  document.body.removeChild(textarea);
  return ok;
}

export function CitationDrawer({
  open,
  citation,
  loading = false,
  error = null,
  query,
  onClose,
  onOpenKnowledgeBase,
}: CitationDrawerProps) {
  const [copiedField, setCopiedField] = useState<CopyField>(null);
  const copyTimerRef = useRef<number | null>(null);

  const clearCopyTimer = useCallback(() => {
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (!open) {
      clearCopyTimer();
      setCopiedField(null);
      return;
    }
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose, clearCopyTimer]);

  useEffect(() => {
    return () => clearCopyTimer();
  }, [clearCopyTimer]);

  const excerptText = useMemo(() => {
    if (!citation) return "";
    return (citation.content || citation.snippet || "").trim();
  }, [citation]);

  const highlightedExcerpt = useMemo(
    () => renderHighlightedText(excerptText, query),
    [excerptText, query],
  );

  const handleCopy = useCallback(
    async (field: Exclude<CopyField, null>, value?: string) => {
      if (!value) return;
      const ok = await writeClipboardText(value);
      if (!ok) return;
      clearCopyTimer();
      setCopiedField(field);
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedField((curr) => (curr === field ? null : curr));
        copyTimerRef.current = null;
      }, COPY_RESET_MS);
    },
    [clearCopyTimer],
  );

  if (!open) return null;

  const title = citation?.filename || citation?.document_id || "Citation";
  const hasScores =
    typeof citation?.score === "number" ||
    typeof citation?.bm25_score === "number" ||
    typeof citation?.vector_score === "number";
  const tags = citation?.tags ?? [];

  return createPortal(
    <div
      className="animate-fade fixed inset-0 z-50 flex justify-end bg-[#09090b]/20 backdrop-blur-[1px]"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="Citation inspector"
    >
      <aside
        className="animate-drawer-in-right flex h-full w-[min(440px,94vw)] flex-col border-l border-[#e4e4e7] bg-white shadow-[-16px_0_40px_-14px_rgba(9,9,11,0.18),0_4px_12px_-4px_rgba(9,9,11,0.08)]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <header className="flex h-[52px] shrink-0 items-center justify-between gap-2 border-b border-[#e4e4e7] px-3.5">
          <div className="flex min-w-0 items-center gap-2">
            <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-[#e4e4e7] bg-[#f6f6f7] text-[#52525b]">
              <FileTextIcon className="h-3.5 w-3.5" />
            </span>
            <h2
              title={title}
              className="truncate text-[13.5px] font-semibold tracking-[-0.02em] text-[#09090b]"
            >
              {title}
            </h2>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close citation drawer"
            className="btn-ghost btn-press flex h-7 w-7 shrink-0 items-center justify-center"
          >
            <CloseIcon className="h-4 w-4" />
          </button>
        </header>

        {/* Body */}
        <div className="min-h-0 flex-1 overflow-y-auto px-3.5 py-3">
          {error && (
            <div className="mb-3 rounded-lg border border-[var(--pastel-red-border)] bg-[var(--pastel-red-bg)] px-3 py-2 text-[12px] text-[var(--pastel-red-ink)]">
              {error}
            </div>
          )}

          {loading ? (
            <div className="space-y-3" aria-busy="true" aria-label="Loading citation">
              <div className="animate-shimmer h-7 w-3/4 rounded-md border border-[#e4e4e7]" />
              <div className="animate-shimmer h-14 rounded-lg border border-[#e4e4e7]" />
              <div className="animate-shimmer h-36 rounded-lg border border-[#e4e4e7]" />
              <div className="animate-shimmer h-28 rounded-lg border border-[#e4e4e7]" />
            </div>
          ) : !citation ? (
            <div className="px-4 py-14 text-center text-[12.5px] text-[#71717a]">
              Select a citation to inspect source provenance and chunk excerpt.
            </div>
          ) : (
            <div className="space-y-3.5">
              {/* Metadata strip */}
              <section aria-label="Citation metadata" className="space-y-2.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  {typeof citation.page_no === "number" && (
                    <Badge tone="neutral" size="sm" className="font-mono-data">
                      p.{citation.page_no}
                    </Badge>
                  )}
                  {citation.department && (
                    <Badge tone="neutral" size="sm">
                      {citation.department}
                    </Badge>
                  )}
                  {citation.classification && (
                    <Badge
                      tone={getClassificationTone(citation.classification)}
                      size="sm"
                      dot
                      className="capitalize"
                    >
                      {citation.classification}
                    </Badge>
                  )}
                  {citation.tile_ref && (
                    <Badge tone="neutral" size="sm" className="font-mono-data">
                      tile:{citation.tile_ref}
                    </Badge>
                  )}
                </div>

                {hasScores && (
                  <div className="grid grid-cols-3 gap-1.5 rounded-lg border border-[#e4e4e7] bg-[#fafafa] p-2">
                    <div className="min-w-0">
                      <div className="text-[10px] font-medium tracking-[0.04em] text-[#71717a] uppercase">
                        RRF Score
                      </div>
                      <div className="font-mono-data mt-0.5 text-[12px] font-medium text-[#09090b] tabular-nums">
                        {formatScore(citation.score)}
                      </div>
                    </div>
                    <div className="min-w-0 border-l border-[#e4e4e7] pl-2">
                      <div className="text-[10px] font-medium tracking-[0.04em] text-[#71717a] uppercase">
                        BM25
                      </div>
                      <div className="font-mono-data mt-0.5 text-[12px] font-medium text-[#09090b] tabular-nums">
                        {formatScore(citation.bm25_score)}
                      </div>
                    </div>
                    <div className="min-w-0 border-l border-[#e4e4e7] pl-2">
                      <div className="text-[10px] font-medium tracking-[0.04em] text-[#71717a] uppercase">
                        Vector
                      </div>
                      <div className="font-mono-data mt-0.5 text-[12px] font-medium text-[#09090b] tabular-nums">
                        {formatScore(citation.vector_score)}
                      </div>
                    </div>
                  </div>
                )}
              </section>

              {/* Equipment tag chips */}
              {tags.length > 0 && (
                <section aria-label="Equipment and document tags" className="space-y-1.5">
                  <h3 className="text-[10.5px] font-semibold tracking-[0.05em] text-[#71717a] uppercase">
                    Tags
                  </h3>
                  <div className="flex flex-wrap gap-1.5">
                    {tags.map((tag) => (
                      <span
                        key={tag}
                        className="font-mono-data inline-flex items-center rounded-md border border-[#e4e4e7] bg-[#f6f6f7] px-2 py-0.5 text-[11px] font-medium text-[#27272a]"
                      >
                        {tag}
                      </span>
                    ))}
                  </div>
                </section>
              )}

              {/* Matched chunk excerpt */}
              <section aria-label="Matched excerpt" className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-[10.5px] font-semibold tracking-[0.05em] text-[#71717a] uppercase">
                    Matched Excerpt
                  </h3>
                  <button
                    type="button"
                    onClick={() => void handleCopy("excerpt", excerptText)}
                    disabled={!excerptText}
                    className="btn-ghost btn-press inline-flex h-6 items-center gap-1 px-1.5 text-[11px] font-medium text-[#52525b] disabled:opacity-40"
                  >
                    {copiedField === "excerpt" ? (
                      <>
                        <CheckIcon className="h-3 w-3 text-[#16a34a]" />
                        <span>Copied</span>
                      </>
                    ) : (
                      <>
                        <CopyIcon className="h-3 w-3" />
                        <span>Copy</span>
                      </>
                    )}
                  </button>
                </div>

                <div className="rounded-lg border border-[#e4e4e7] bg-[#fafafa] p-3 text-[12.5px] leading-[1.6] text-[#18181b]">
                  {excerptText ? (
                    <p className="whitespace-pre-wrap break-words">
                      {highlightedExcerpt}
                    </p>
                  ) : (
                    <p className="text-[#71717a]">No chunk excerpt provided.</p>
                  )}
                </div>
              </section>

              {/* Carbon Obsidian PROVENANCE block */}
              <section
                aria-label="Provenance seal"
                className="overflow-hidden rounded-lg border border-[#27272a] bg-[#0f1115] text-[#e4e4e7] shadow-[0_4px_14px_-6px_rgba(9,9,11,0.45)]"
              >
                <div className="flex items-center justify-between gap-2 border-b border-white/10 px-3 py-2">
                  <div className="flex items-center gap-1.5">
                    <ShieldIcon className="h-3.5 w-3.5 text-[#a1a1aa]" />
                    <span className="font-mono-data text-[10px] font-semibold tracking-[0.08em] text-[#a1a1aa] uppercase">
                      Provenance
                    </span>
                  </div>
                  <span className="font-mono-data text-[10px] text-[#71717a]">
                    LOCAL SEAL
                  </span>
                </div>

                <dl className="divide-y divide-white/5 text-[11.5px]">
                  <div className="flex items-center justify-between gap-2 px-3 py-2">
                    <dt className="shrink-0 font-mono-data text-[10.5px] text-[#a1a1aa]">
                      document_id
                    </dt>
                    <dd className="flex min-w-0 items-center gap-1.5">
                      <span
                        title={citation.document_id}
                        className="font-mono-data truncate text-[#f4f4f5]"
                      >
                        {citation.document_id}
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          void handleCopy("document_id", citation.document_id)
                        }
                        aria-label="Copy document ID"
                        className="shrink-0 rounded p-1 text-[#a1a1aa] transition-colors hover:bg-white/10 hover:text-white"
                      >
                        {copiedField === "document_id" ? (
                          <CheckIcon className="h-3 w-3 text-[#4ade80]" />
                        ) : (
                          <CopyIcon className="h-3 w-3" />
                        )}
                      </button>
                    </dd>
                  </div>

                  <div className="flex items-center justify-between gap-2 px-3 py-2">
                    <dt className="shrink-0 font-mono-data text-[10.5px] text-[#a1a1aa]">
                      chunk_id
                    </dt>
                    <dd className="flex min-w-0 items-center gap-1.5">
                      <span
                        title={citation.chunk_id}
                        className="font-mono-data truncate text-[#f4f4f5]"
                      >
                        {citation.chunk_id}
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          void handleCopy("chunk_id", citation.chunk_id)
                        }
                        aria-label="Copy chunk ID"
                        className="shrink-0 rounded p-1 text-[#a1a1aa] transition-colors hover:bg-white/10 hover:text-white"
                      >
                        {copiedField === "chunk_id" ? (
                          <CheckIcon className="h-3 w-3 text-[#4ade80]" />
                        ) : (
                          <CopyIcon className="h-3 w-3" />
                        )}
                      </button>
                    </dd>
                  </div>

                  <div className="flex items-start justify-between gap-2 px-3 py-2">
                    <dt className="shrink-0 pt-0.5 font-mono-data text-[10.5px] text-[#a1a1aa]">
                      sha256
                    </dt>
                    <dd className="flex min-w-0 items-start gap-1.5">
                      <span
                        title={citation.sha256 || "Not available"}
                        className="font-mono-data break-all text-right text-[11px] text-[#d4d4d8]"
                      >
                        {citation.sha256 || "—"}
                      </span>
                      {citation.sha256 && (
                        <button
                          type="button"
                          onClick={() =>
                            void handleCopy("sha256", citation.sha256)
                          }
                          aria-label="Copy SHA-256 hash"
                          className="shrink-0 rounded p-1 text-[#a1a1aa] transition-colors hover:bg-white/10 hover:text-white"
                        >
                          {copiedField === "sha256" ? (
                            <CheckIcon className="h-3 w-3 text-[#4ade80]" />
                          ) : (
                            <CopyIcon className="h-3 w-3" />
                          )}
                        </button>
                      )}
                    </dd>
                  </div>
                </dl>
              </section>
            </div>
          )}
        </div>

        {/* Footer */}
        <footer className="flex shrink-0 items-center justify-between gap-2 border-t border-[#e4e4e7] bg-[#f6f6f7] px-3.5 py-2.5">
          <div className="flex min-w-0 items-center gap-1.5 text-[11px] text-[#52525b]">
            <KnowledgeIcon className="h-3.5 w-3.5 shrink-0 text-[#71717a]" />
            <span className="truncate font-mono-data">
              {citation ? "Verified local KB source" : "Knowledge Base Inspector"}
            </span>
          </div>

          {onOpenKnowledgeBase && citation && (
            <button
              type="button"
              onClick={() => onOpenKnowledgeBase(citation.document_id)}
              className="btn-primary btn-press inline-flex h-7 shrink-0 items-center gap-1.5 px-2.5 text-[11.5px] font-medium"
            >
              <span>Open in Knowledge Base</span>
              <ExternalArrowIcon className="h-3 w-3" />
            </button>
          )}
        </footer>
      </aside>
    </div>,
    document.body,
  );
}
