import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type FormEvent,
  type ReactNode,
} from "react";
import { Badge } from "../components/Badge";
import {
  CheckIcon,
  CloseIcon,
  CopyIcon,
  KnowledgeIcon,
  RefreshIcon,
  SearchIcon,
  TrashIcon,
  UploadIcon,
} from "../components/Icons";
import { runWorker } from "../services/api";
import type { RagChunk, Session } from "../types/api";

interface KnowledgePageProps {
  session: Session;
  onAskWorkbench: (prompt: string) => void;
}

interface StoredDoc {
  document_id: string;
  filename: string;
  size_bytes: number;
  sha256: string;
  chunk_count: number;
  embedded: boolean;
  created_at: number;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Safe React-node query-term highlighting (pure JSX, no raw HTML injection).
 */
function highlightMatches(text: string, query: string): ReactNode {
  const terms = Array.from(
    new Set(
      query
        .trim()
        .split(/\s+/)
        .map((t) => t.trim())
        .filter((t) => t.length >= 2),
    ),
  );
  if (terms.length === 0) return text;
  const pattern = new RegExp(`(${terms.map(escapeRegExp).join("|")})`, "gi");
  const parts = text.split(pattern);
  const lowerTerms = new Set(terms.map((t) => t.toLowerCase()));
  return parts.map((part, idx) =>
    lowerTerms.has(part.toLowerCase()) ? (
      <mark
        key={idx}
        className="rounded-sm bg-[#f8f0da] px-0.5 text-[#141310]"
      >
        {part}
      </mark>
    ) : (
      part
    ),
  );
}

export function KnowledgePage({ session, onAskWorkbench }: KnowledgePageProps) {
  const isReviewer = session.role === "reviewer";
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [docs, setDocs] = useState<StoredDoc[]>([]);
  const [dragging, setDragging] = useState(false);
  const [indexing, setIndexing] = useState(false);
  const [indexNote, setIndexNote] = useState("");
  const [query, setQuery] = useState("");
  const [activeQuery, setActiveQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [results, setResults] = useState<RagChunk[] | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [error, setError] = useState("");

  const refreshDocs = useCallback(async () => {
    if (isReviewer) return;
    try {
      const res = await runWorker(session.token, {
        worker: "rag",
        action: "list_docs",
        args: {},
      });
      const payload = (res.result ?? {}) as { documents?: StoredDoc[] };
      setDocs(Array.isArray(payload.documents) ? payload.documents : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load documents.");
    }
  }, [session.token, isReviewer]);

  useEffect(() => {
    void refreshDocs();
  }, [refreshDocs]);

  const stats = useMemo(() => {
    const totalChunks = docs.reduce((sum, d) => sum + d.chunk_count, 0);
    const embeddedCount = docs.filter((d) => d.embedded).length;
    const bm25Count = docs.length - embeddedCount;
    return { totalChunks, embeddedCount, bm25Count };
  }, [docs]);

  const maxHitScore = useMemo(() => {
    if (!results || results.length === 0) return 1;
    const max = Math.max(
      ...results.map((r) => (typeof r.score === "number" ? r.score : 0)),
    );
    return max > 0 ? max : 1;
  }, [results]);

  async function ingestFiles(files: FileList | File[]) {
    if (isReviewer || indexing) return;
    const list = Array.from(files);
    if (list.length === 0) return;

    setError("");
    setIndexNote("");
    setIndexing(true);
    let indexedCount = 0;
    try {
      for (const file of list) {
        const text = await file.text();
        if (!text.trim()) continue;
        await runWorker(session.token, {
          worker: "rag",
          action: "index_doc",
          args: {
            text: text.slice(0, 200_000),
            document_id: file.name,
            filename: file.name,
            page_no: 1,
            max_chars: 900,
            embed: true,
          },
        });
        indexedCount++;
      }
      setResults(null);
      await refreshDocs();
      if (indexedCount > 0) {
        setIndexNote(
          `Indexed ${indexedCount} ${indexedCount === 1 ? "document" : "documents"} locally into SQLite.`,
        );
      }
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to index document.",
      );
    } finally {
      setIndexing(false);
    }
  }

  function handleDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setDragging(false);
    if (e.dataTransfer?.files?.length) {
      void ingestFiles(e.dataTransfer.files);
    }
  }

  async function handleSearch(e: FormEvent) {
    e.preventDefault();
    const q = query.trim();
    if (!q || docs.length === 0 || isReviewer) return;

    setError("");
    setSearching(true);
    setActiveQuery(q);
    try {
      const res = await runWorker(session.token, {
        worker: "rag",
        action: "hybrid_search",
        args: { query: q, top_k: 6 },
      });
      const payload = (res.result ?? {}) as { hits?: RagChunk[] };
      setResults(Array.isArray(payload.hits) ? payload.hits : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Hybrid search failed.");
    } finally {
      setSearching(false);
    }
  }

  async function removeDoc(docId: string) {
    try {
      await runWorker(session.token, {
        worker: "rag",
        action: "delete_doc",
        args: { document_id: docId },
      });
      setConfirmDeleteId(null);
      setResults(null);
      await refreshDocs();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to delete document.");
    }
  }

  async function copySha(sha: string, docId: string) {
    try {
      await navigator.clipboard.writeText(sha);
      setCopiedId(docId);
      window.setTimeout(() => setCopiedId(null), 1500);
    } catch {
      // ignore clipboard errors
    }
  }

  function sendChunkToWorkbench(chunk: RagChunk) {
    const body = chunk.content || chunk.text || "";
    const pageSuffix =
      typeof chunk.page_no === "number" ? ` (p. ${chunk.page_no})` : "";
    const prompt = [
      `Using this excerpt from local document "${chunk.document_id}"${pageSuffix}:`,
      "",
      `> ${body}`,
      "",
      (activeQuery || query).trim()
        ? `Answer the following question: ${(activeQuery || query).trim()}`
        : "Summarize the key findings, tags, and action items from this excerpt.",
    ].join("\n");
    onAskWorkbench(prompt);
  }

  return (
    <div className="space-y-8">
      <header className="animate-enter flex flex-wrap items-end justify-between gap-4">
        <div className="space-y-2">
          <h1 className="font-editorial text-[34px] leading-tight text-[#141310]">
            Knowledge Base
          </h1>
          <p className="max-w-2xl text-[14px] text-[#5c5950]">
            Persistent local SQLite + Ollama 768-dim vector RAG (
            <span className="font-mono-data text-[#2d2b26]">
              nomic-embed-text
            </span>
            ). Nothing leaves this device.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void refreshDocs()}
          className="btn-press btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-[12px] font-medium"
        >
          <RefreshIcon className="h-3.5 w-3.5" />
          Refresh
        </button>
      </header>

      {/* Compact single divided summary bar */}
      <section className="surface-card animate-enter stagger-1 grid grid-cols-2 divide-y divide-[#e4e1d8] sm:grid-cols-4 sm:divide-x sm:divide-y-0">
        {[
          { label: "Documents", value: docs.length, tone: "text-[#141310]" },
          { label: "Total Chunks", value: stats.totalChunks, tone: "text-[#141310]" },
          { label: "768-dim Embedded", value: stats.embeddedCount, tone: "text-[#23533a]" },
          { label: "BM25 Index", value: stats.bm25Count, tone: "text-[#5c5950]" },
        ].map((item) => (
          <div key={item.label} className="px-5 py-3.5">
            <div className="text-[11px] font-medium text-[#5c5950]">
              {item.label}
            </div>
            <div
              className={`font-mono-data mt-1 text-[18px] font-semibold tabular-nums ${item.tone}`}
            >
              {item.value}
            </div>
          </div>
        ))}
      </section>

      {isReviewer && (
        <div className="rounded-lg border border-[#e8d7a6] bg-[#f8f0da] px-4 py-3 text-[13px] text-[#7a5200]">
          Reviewer role is read-only — document indexing and worker search are
          disabled.
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="rounded-lg border border-[#ebc8c7] bg-[#f9e7e7] px-4 py-3 text-[13px] text-[#8c2624]"
        >
          {error}
        </div>
      )}

      {indexNote && (
        <div className="flex items-center justify-between rounded-lg border border-[#cfe0d4] bg-[#eaf2ec] px-4 py-2.5 text-[13px] text-[#23533a]">
          <span className="inline-flex items-center gap-2">
            <CheckIcon className="h-4 w-4" />
            {indexNote}
          </span>
          <button
            type="button"
            onClick={() => setIndexNote("")}
            aria-label="Dismiss indexing notice"
            className="text-[#23533a] hover:opacity-75"
          >
            <CloseIcon className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Tactile drag-and-drop ingestion strip */}
      <div
        onDragOver={(e) => {
          e.preventDefault();
          if (!isReviewer) setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={handleDrop}
        className={`drafting-grid animate-enter stagger-2 relative flex flex-wrap items-center justify-between gap-4 rounded-xl border border-dashed px-6 py-5 transition-colors ${
          dragging
            ? "border-[#1b5073] bg-[#e5f0f7]/50"
            : "border-[#cfcbc0] bg-[#f8f7f3]"
        }`}
      >
        <span
          aria-hidden="true"
          className="pointer-events-none absolute top-2 left-2 h-2.5 w-2.5 border-t border-l border-[#6f6b61]"
        />
        <span
          aria-hidden="true"
          className="pointer-events-none absolute top-2 right-2 h-2.5 w-2.5 border-t border-r border-[#6f6b61]"
        />
        <span
          aria-hidden="true"
          className="pointer-events-none absolute bottom-2 left-2 h-2.5 w-2.5 border-b border-l border-[#6f6b61]"
        />
        <span
          aria-hidden="true"
          className="pointer-events-none absolute bottom-2 right-2 h-2.5 w-2.5 border-b border-r border-[#6f6b61]"
        />

        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept=".txt,.md,.csv,.json,.log,.yaml,.yml,.py,.sql"
          aria-label="Upload knowledge base documents"
          className="hidden"
          onChange={(e) => {
            if (e.target.files?.length) {
              void ingestFiles(e.target.files);
              e.target.value = "";
            }
          }}
        />

        <div className="flex items-center gap-3.5">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-[#e4e1d8] bg-white text-[#5c5950]">
            <UploadIcon className="h-4 w-4" />
          </div>
          <div>
            <div className="text-[13.5px] font-medium text-[#141310]">
              {indexing
                ? "Chunking, embedding & saving to SQLite..."
                : "Drop documents to ingest into local SQLite RAG"}
            </div>
            <div className="font-mono-data mt-0.5 text-[11px] text-[#5c5950]">
              .md · .txt · .csv · .log · .json · .yaml · .py · .sql
            </div>
          </div>
        </div>

        <button
          type="button"
          disabled={isReviewer || indexing}
          onClick={() => fileInputRef.current?.click()}
          className="btn-press btn-primary inline-flex items-center gap-1.5 px-4 py-2 text-[12px] font-medium"
        >
          <UploadIcon className="h-3.5 w-3.5" />
          {indexing ? "Indexing..." : "Choose files"}
        </button>
      </div>

      {/* Hybrid Search */}
      <section className="animate-enter stagger-3 space-y-4">
        <div className="flex items-baseline justify-between gap-2">
          <h2 className="text-[14px] font-semibold text-[#141310]">
            Hybrid Vector + BM25 Search
          </h2>
          <span className="font-mono-data text-[11px] tabular-nums text-[#5c5950]">
            {docs.length} docs · {stats.totalChunks} chunks in SQLite
          </span>
        </div>

        <form
          onSubmit={(e) => void handleSearch(e)}
          className="surface-card flex items-center gap-2.5 px-4 py-2"
        >
          <SearchIcon className="h-4 w-4 shrink-0 text-[#6f6b61]" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            disabled={isReviewer || docs.length === 0}
            placeholder={
              docs.length === 0
                ? "Upload at least one document above to search..."
                : "Search SOPs, equipment tags, thresholds, or notes..."
            }
            className="w-full bg-transparent text-[14px] text-[#141310] placeholder-[#6f6b61] outline-none disabled:cursor-not-allowed"
          />
          {query && (
            <button
              type="button"
              onClick={() => {
                setQuery("");
                setResults(null);
                setActiveQuery("");
              }}
              aria-label="Clear search query"
              className="btn-press btn-ghost p-1 text-[#6f6b61] hover:text-[#141310]"
            >
              <CloseIcon className="h-3.5 w-3.5" />
            </button>
          )}
          <button
            type="submit"
            disabled={isReviewer || searching || !query.trim() || docs.length === 0}
            className="btn-press btn-primary shrink-0 px-4 py-1.5 text-[12px] font-medium"
          >
            {searching ? "Searching..." : "Search"}
          </button>
        </form>

        {results && (
          <div className="space-y-3">
            {results.length === 0 ? (
              <div className="surface-card p-8 text-center text-[13px] text-[#5c5950]">
                No matching chunks found for &ldquo;{activeQuery || query}&rdquo;.
              </div>
            ) : (
              results.map((chunk, idx) => {
                const score = typeof chunk.score === "number" ? chunk.score : null;
                const barPct =
                  score !== null
                    ? Math.max(8, Math.min(100, (score / maxHitScore) * 100))
                    : 0;
                const body = chunk.content || chunk.text || "";

                return (
                  <article
                    key={`${chunk.chunk_id}-${idx}`}
                    className="surface-card space-y-3 p-5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge tone="blue">{chunk.document_id}</Badge>
                        {typeof chunk.page_no === "number" && (
                          <Badge tone="neutral">p. {chunk.page_no}</Badge>
                        )}
                        {Array.isArray(chunk.tags) &&
                          chunk.tags.slice(0, 3).map((tag) => (
                            <Badge key={tag} tone="neutral">
                              {tag}
                            </Badge>
                          ))}
                      </div>

                      <div className="flex items-center gap-3">
                        {score !== null && (
                          <div className="flex items-center gap-2">
                            <div
                              className="h-1.5 w-20 overflow-hidden rounded-full bg-[#ebe8e0]"
                              title={`Relative relevance: ${barPct.toFixed(0)}%`}
                            >
                              <div
                                className="h-full rounded-full bg-[#23533a]"
                                style={{ width: `${barPct}%` }}
                              />
                            </div>
                            <span className="font-mono-data text-[11.5px] font-medium tabular-nums text-[#23533a]">
                              {score.toFixed(3)}
                            </span>
                          </div>
                        )}

                        <button
                          type="button"
                          onClick={() => sendChunkToWorkbench(chunk)}
                          className="btn-press btn-secondary px-2.5 py-1 text-[11px] font-medium"
                        >
                          Cite in Workbench
                        </button>
                      </div>
                    </div>

                    <p className="whitespace-pre-wrap text-[13.5px] leading-relaxed text-[#2d2b26]">
                      {highlightMatches(body, activeQuery || query)}
                    </p>
                  </article>
                );
              })
            )}
          </div>
        )}
      </section>

      {/* Document Shelf Table */}
      <section className="space-y-3">
        <h2 className="text-[14px] font-semibold text-[#141310]">
          Document Shelf
        </h2>

        <div className="surface-card overflow-hidden">
          {docs.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 px-6 py-12 text-center">
              <KnowledgeIcon className="h-5 w-5 text-[#6f6b61]" />
              <div className="text-[13.5px] font-medium text-[#141310]">
                Library is empty
              </div>
              <p className="max-w-sm text-[12.5px] text-[#5c5950]">
                Ingest technical manuals, SOPs, or inspection logs above to
                build a local offline retrieval index.
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-[13px]">
                <thead>
                  <tr className="border-b border-[#e4e1d8] bg-[#f2f0ea] text-[11.5px] font-semibold text-[#5c5950]">
                    <th className="px-4 py-2.5">Filename</th>
                    <th className="px-4 py-2.5">Size</th>
                    <th className="px-4 py-2.5">Chunks</th>
                    <th className="px-4 py-2.5">Index</th>
                    <th className="px-4 py-2.5">SHA-256</th>
                    <th className="px-4 py-2.5 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#e4e1d8] bg-white">
                  {docs.map((doc) => {
                    const confirming = confirmDeleteId === doc.document_id;
                    return (
                      <tr key={doc.document_id} className="hover:bg-[#f8f7f3]">
                        <td className="max-w-[260px] truncate px-4 py-3 font-medium text-[#141310]">
                          {doc.filename}
                        </td>
                        <td className="font-mono-data whitespace-nowrap px-4 py-3 text-[12px] tabular-nums text-[#5c5950]">
                          {formatBytes(doc.size_bytes)}
                        </td>
                        <td className="font-mono-data whitespace-nowrap px-4 py-3 text-[12px] tabular-nums text-[#2d2b26]">
                          {doc.chunk_count}
                        </td>
                        <td className="whitespace-nowrap px-4 py-3">
                          <Badge tone={doc.embedded ? "green" : "neutral"}>
                            {doc.embedded ? "768-dim Embedded" : "BM25"}
                          </Badge>
                        </td>
                        <td className="whitespace-nowrap px-4 py-3">
                          <button
                            type="button"
                            onClick={() => void copySha(doc.sha256, doc.document_id)}
                            title={`Click to copy full hash: ${doc.sha256}`}
                            className="btn-press font-mono-data inline-flex items-center gap-1.5 rounded px-1.5 py-0.5 text-[11.5px] text-[#5c5950] hover:bg-[#ebe8e0] hover:text-[#141310]"
                          >
                            {copiedId === doc.document_id ? (
                              <>
                                <CheckIcon className="h-3 w-3 text-[#23533a]" />
                                <span className="text-[#23533a]">Copied</span>
                              </>
                            ) : (
                              <>
                                <span>{doc.sha256.slice(0, 12)}…</span>
                                <CopyIcon className="h-3 w-3" />
                              </>
                            )}
                          </button>
                        </td>
                        <td className="whitespace-nowrap px-4 py-3 text-right">
                          {confirming ? (
                            <div className="inline-flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => void removeDoc(doc.document_id)}
                                className="btn-press rounded border border-[#ebc8c7] bg-[#f9e7e7] px-2 py-0.5 text-[11px] font-medium text-[#8c2624] hover:border-[#8c2624]"
                              >
                                Confirm
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteId(null)}
                                className="btn-press btn-ghost px-2 py-0.5 text-[11px]"
                              >
                                Cancel
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              disabled={isReviewer}
                              onClick={() => setConfirmDeleteId(doc.document_id)}
                              aria-label={`Remove ${doc.filename}`}
                              className="btn-press btn-ghost inline-flex items-center p-1.5 text-[#5c5950] hover:bg-[#f9e7e7] hover:text-[#8c2624]"
                            >
                              <TrashIcon className="h-3.5 w-3.5" />
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
