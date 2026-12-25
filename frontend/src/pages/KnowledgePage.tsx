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
import { CheckIcon, CloseIcon, CopyIcon, RefreshIcon, SearchIcon, TrashIcon, UploadIcon } from "../components/Icons";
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

const formatBytes = (b: number) =>
  b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(1)} KB` : `${(b / 1048576).toFixed(1)} MB`;

function getExt(name: string): string {
  const m = /\.([a-z0-9]+)$/i.exec(name.trim());
  return m ? m[1].toUpperCase() : "TXT";
}

function extTone(ext: string): string {
  switch (ext) {
    case "PDF":
      return "border-[#fecaca] bg-[#fef2f2] text-[#991b1b]";
    case "XLSX":
    case "XLSM":
    case "XLS":
    case "CSV":
      return "border-[#bbf7d0] bg-[#f0fdf4] text-[#166534]";
    case "DOCX":
    case "MD":
      return "border-[#bfdbfe] bg-[#eff6ff] text-[#1d4ed8]";
    case "JSON":
      return "border-[#fde68a] bg-[#fffbeb] text-[#92400e]";
    case "LOG":
      return "border-[#e4e4e7] bg-[#0f1115] text-[#e4e4e7]";
    default:
      return "border-[#e4e4e7] bg-[#f4f4f5] text-[#52525b]";
  }
}

const BINARY_DOC_RE = /\.(pdf|xlsx|xlsm|xls|docx)$/i;

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(`Could not read ${file.name}`));
    reader.onload = () => {
      const dataUrl = String(reader.result || "");
      const idx = dataUrl.indexOf(",");
      resolve(idx >= 0 ? dataUrl.slice(idx + 1) : dataUrl);
    };
    reader.readAsDataURL(file);
  });
}

function highlightMatches(text: string, query: string): ReactNode {
  const terms = Array.from(new Set(query.trim().split(/\s+/).filter((t) => t.length >= 2)));
  if (!terms.length) return text;
  const escaped = terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const lower = new Set(terms.map((t) => t.toLowerCase()));
  return text.split(new RegExp(`(${escaped.join("|")})`, "gi")).map((part, i) =>
    lower.has(part.toLowerCase()) ? (
      <mark key={i} className="rounded-xs bg-[#fef3c7] px-0.5 font-medium text-[#09090b] ring-1 ring-[#fde68a]">
        {part}
      </mark>
    ) : (
      part
    ),
  );
}

export function KnowledgePage({ session, onAskWorkbench }: KnowledgePageProps) {
  const isReviewer = session.role === "reviewer";
  const fileRef = useRef<HTMLInputElement>(null);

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
      const res = await runWorker(session.token, { worker: "rag", action: "list_docs", args: {} });
      const payload = (res.result ?? {}) as { documents?: StoredDoc[] };
      setDocs(Array.isArray(payload.documents) ? payload.documents : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load documents.");
    }
  }, [session.token, isReviewer]);

  useEffect(() => { void refreshDocs(); }, [refreshDocs]);

  const stats = useMemo(
    () => ({
      chunks: docs.reduce((s, d) => s + d.chunk_count, 0),
      embedded: docs.filter((d) => d.embedded).length,
    }),
    [docs],
  );

  const maxScore = useMemo(() => {
    if (!results?.length) return 1;
    const m = Math.max(...results.map((r) => (typeof r.score === "number" ? r.score : 0)));
    return m > 0 ? m : 1;
  }, [results]);

  async function ingestFiles(files: FileList | File[]) {
    if (isReviewer || indexing) return;
    const list = Array.from(files);
    if (!list.length) return;
    setError("");
    setIndexNote("");
    setIndexing(true);
    let count = 0;
    try {
      for (const file of list) {
        if (file.size > 10 * 1024 * 1024) {
          throw new Error(`"${file.name}" exceeds the 10 MB local limit.`);
        }
        if (BINARY_DOC_RE.test(file.name)) {
          const content_b64 = await readFileAsBase64(file);
          await runWorker(session.token, {
            worker: "rag",
            action: "index_file",
            args: { document_id: file.name, filename: file.name, content_b64, page_no: 1, max_chars: 900, embed: true },
          });
          count++;
        } else {
          const text = await file.text();
          if (!text.trim()) continue;
          await runWorker(session.token, {
            worker: "rag",
            action: "index_doc",
            args: { text: text.slice(0, 200_000), document_id: file.name, filename: file.name, page_no: 1, max_chars: 900, embed: true },
          });
          count++;
        }
      }
      setResults(null);
      await refreshDocs();
      if (count > 0) setIndexNote(`Indexed ${count} ${count === 1 ? "doc" : "docs"}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to index document.");
    } finally {
      setIndexing(false);
    }
  }

  async function handleSearch(e: FormEvent) {
    e.preventDefault();
    const q = query.trim();
    if (!q || !docs.length || isReviewer) return;
    setError("");
    setSearching(true);
    setActiveQuery(q);
    try {
      const res = await runWorker(session.token, { worker: "rag", action: "hybrid_search", args: { query: q, top_k: 6 } });
      const payload = (res.result ?? {}) as { hits?: RagChunk[] };
      setResults(Array.isArray(payload.hits) ? payload.hits : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Search failed.");
    } finally {
      setSearching(false);
    }
  }

  async function removeDoc(docId: string) {
    try {
      await runWorker(session.token, { worker: "rag", action: "delete_doc", args: { document_id: docId } });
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
    } catch { /* ignore */ }
  }

  return (
    <div className="animate-enter space-y-4">
      {/* Compact header + inline telemetry pills */}
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-[20px] font-semibold tracking-[-0.025em] text-[#09090b]">Knowledge</h1>
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-mono-data inline-flex items-center gap-1.5 rounded-md border border-[#e4e4e7] bg-white px-2 py-1 text-[11px] text-[#27272a]">
              <strong className="font-semibold text-[#09090b]">{docs.length}</strong>
              <span className="text-[#71717a]">docs</span>
            </span>
            <span className="font-mono-data inline-flex items-center gap-1.5 rounded-md border border-[#e4e4e7] bg-white px-2 py-1 text-[11px] text-[#27272a]">
              <strong className="font-semibold text-[#09090b]">{stats.chunks}</strong>
              <span className="text-[#71717a]">chunks</span>
            </span>
            <span className="font-mono-data inline-flex items-center gap-1.5 rounded-md border border-[#bbf7d0] bg-[#f0fdf4] px-2 py-1 text-[11px] text-[#166534]">
              <span className={`h-1.5 w-1.5 rounded-full ${stats.embedded > 0 ? "bg-[#166534]" : "bg-[#86efac]"}`} />
              <strong className="font-semibold">{stats.embedded}</strong>
              <span>embedded</span>
            </span>
          </div>
          <button
            type="button"
            onClick={() => void refreshDocs()}
            className="btn-press btn-secondary inline-flex items-center gap-1.5 px-2.5 py-1 text-[12px] font-medium"
          >
            <RefreshIcon className="h-3.5 w-3.5" />
            Refresh
          </button>
        </div>
      </header>

      {isReviewer && (
        <div className="rounded-md border border-[#fde68a] bg-[#fffbeb] px-3 py-2 text-[12px] text-[#92400e]">
          Read-only reviewer mode. Indexing and search are disabled.
        </div>
      )}
      {error && (
        <div role="alert" className="rounded-md border border-[#fecaca] bg-[#fef2f2] px-3 py-2 text-[12px] text-[#991b1b]">
          {error}
        </div>
      )}
      {indexNote && (
        <div className="flex items-center justify-between rounded-md border border-[#bbf7d0] bg-[#f0fdf4] px-3 py-2 text-[12px] text-[#166534]">
          <span className="inline-flex items-center gap-1.5"><CheckIcon className="h-3.5 w-3.5" />{indexNote}</span>
          <button type="button" onClick={() => setIndexNote("")} aria-label="Dismiss" className="hover:opacity-70">
            <CloseIcon className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Slim upload bar with progress track */}
      <div
        onDragOver={(e) => { e.preventDefault(); if (!isReviewer) setDragging(true); }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e: DragEvent<HTMLDivElement>) => {
          e.preventDefault();
          setDragging(false);
          if (e.dataTransfer?.files?.length) void ingestFiles(e.dataTransfer.files);
        }}
        className={`relative flex flex-wrap items-center justify-between gap-3 overflow-hidden rounded-lg border border-dashed px-3.5 py-2.5 transition-colors ${
          dragging ? "border-[#1d4ed8] bg-[#eff6ff]" : "border-[#d4d4d8] bg-white hover:border-[#a1a1aa]"
        }`}
      >
        <input
          ref={fileRef}
          type="file"
          multiple
          accept=".pdf,.xlsx,.xlsm,.docx,.md,.txt,.csv,.log,.json"
          aria-label="Upload knowledge documents"
          className="hidden"
          onChange={(e) => { if (e.target.files?.length) { void ingestFiles(e.target.files); e.target.value = ""; } }}
        />
        <div className="flex flex-wrap items-center gap-2.5 text-[12.5px] text-[#27272a]">
          <div className="flex h-6 w-6 items-center justify-center rounded border border-[#e4e4e7] bg-[#fafafa]">
            {indexing ? <RefreshIcon className="h-3.5 w-3.5 animate-spin text-[#1d4ed8]" /> : <UploadIcon className="h-3.5 w-3.5 text-[#52525b]" />}
          </div>
          <span className="font-medium text-[#09090b]">{indexing ? "Chunking & embedding locally..." : "Drop or select files"}</span>
          <div className="hidden items-center gap-1 sm:flex">
            {["PDF", "XLSX", "DOCX", "MD", "TXT", "CSV", "LOG", "JSON"].map((ext) => (
              <span key={ext} className="font-mono-data rounded border border-[#e4e4e7] bg-[#f4f4f5] px-1.5 py-0.25 text-[10px] text-[#71717a]">
                .{ext.toLowerCase()}
              </span>
            ))}
          </div>
        </div>
        <button
          type="button"
          disabled={isReviewer || indexing}
          onClick={() => fileRef.current?.click()}
          className="btn-press btn-secondary px-3 py-1 text-[12px] font-medium"
        >
          {indexing ? "Indexing..." : "Browse"}
        </button>
        {indexing && (
          <div className="absolute right-0 bottom-0 left-0 h-0.5 overflow-hidden bg-[#dbeafe]">
            <div className="animate-soft-pulse h-full w-full bg-[#1d4ed8]" />
          </div>
        )}
      </div>

      {/* Command-style Hybrid Search bar + scored results */}
      <div className="space-y-2.5">
        <form
          onSubmit={(e) => void handleSearch(e)}
          className="surface-elevated flex items-center gap-2.5 px-3.5 py-2 focus-within:border-[#09090b] focus-within:ring-2 focus-within:ring-[#09090b]/5"
        >
          <SearchIcon className="h-4 w-4 shrink-0 text-[#71717a]" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            disabled={isReviewer || !docs.length}
            placeholder={docs.length ? "Hybrid vector + BM25 search across local docs..." : "Index a document to enable search..."}
            className="w-full bg-transparent text-[13px] text-[#09090b] placeholder-[#71717a] outline-none disabled:cursor-not-allowed"
          />
          {!query && docs.length > 0 && !isReviewer && (
            <span className="kbd-key hidden shrink-0 sm:inline-flex">Enter</span>
          )}
          {query && (
            <button
              type="button"
              onClick={() => { setQuery(""); setResults(null); setActiveQuery(""); }}
              aria-label="Clear search"
              className="btn-press btn-ghost p-1 text-[#71717a] hover:text-[#09090b]"
            >
              <CloseIcon className="h-3.5 w-3.5" />
            </button>
          )}
          <button
            type="submit"
            disabled={isReviewer || searching || !query.trim() || !docs.length}
            className="btn-press btn-primary shrink-0 px-3 py-1 text-[12px] font-medium"
          >
            {searching ? "Searching..." : "Search"}
          </button>
        </form>

        {results && (
          <div className="surface-card divide-y divide-[#e4e4e7] overflow-hidden">
            <div className="flex items-center justify-between bg-[#fafafa] px-3.5 py-1.5">
              <span className="font-mono-data text-[11px] text-[#52525b]">
                {results.length} {results.length === 1 ? "match" : "matches"} · <span className="text-[#09090b]">&ldquo;{activeQuery || query}&rdquo;</span>
              </span>
              <button
                type="button"
                onClick={() => { setResults(null); setActiveQuery(""); }}
                className="btn-press btn-ghost px-1.5 py-0.5 text-[11px]"
              >
                Clear
              </button>
            </div>
            {results.length === 0 ? (
              <div className="px-4 py-7 text-center text-[12.5px] text-[#71717a]">No matching chunks found.</div>
            ) : (
              results.map((chunk, idx) => {
                const score = typeof chunk.score === "number" ? chunk.score : null;
                const pct = score !== null ? Math.max(8, Math.min(100, (score / maxScore) * 100)) : 0;
                const body = chunk.content || chunk.text || "";
                return (
                  <div key={`${chunk.chunk_id}-${idx}`} className="space-y-1.5 px-3.5 py-3 transition-colors hover:bg-[#fafafa]">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5">
                        <Badge tone="blue">{chunk.document_id}</Badge>
                        {typeof chunk.page_no === "number" && <Badge tone="neutral">p. {chunk.page_no}</Badge>}
                      </div>
                      <div className="flex items-center gap-2.5">
                        {score !== null && (
                          <div className="flex items-center gap-2">
                            <div className="h-1.5 w-20 overflow-hidden rounded-full bg-[#e4e4e7]">
                              <div
                                className="h-full rounded-full bg-[#166534] transition-all"
                                style={{ width: `${pct}%` }}
                              />
                            </div>
                            <span className="font-mono-data w-11 text-right text-[11px] font-semibold text-[#166534]">
                              {score.toFixed(3)}
                            </span>
                          </div>
                        )}
                        <button
                          type="button"
                          onClick={() =>
                            onAskWorkbench(
                              `Using "${chunk.document_id}"${typeof chunk.page_no === "number" ? ` (p. ${chunk.page_no})` : ""}:\n\n> ${body}\n\n${(activeQuery || query).trim() || "Summarize key findings."}`,
                            )
                          }
                          className="btn-press btn-secondary px-2 py-0.5 text-[11px] font-medium"
                        >
                          Cite
                        </button>
                      </div>
                    </div>
                    <p className="whitespace-pre-wrap text-[12.5px] leading-relaxed text-[#27272a]">
                      {highlightMatches(body, activeQuery || query)}
                    </p>
                  </div>
                );
              })
            )}
          </div>
        )}
      </div>

      {/* Crisp Documents Table */}
      <div className="surface-card overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-[12.5px]">
            <thead>
              <tr className="border-b border-[#e4e4e7] bg-[#fafafa] text-[10.5px] font-semibold uppercase tracking-wide text-[#71717a]">
                <th className="px-3.5 py-2">Document</th>
                <th className="px-3.5 py-2">Type</th>
                <th className="px-3.5 py-2 text-right">Size</th>
                <th className="px-3.5 py-2 text-right">Chunks</th>
                <th className="px-3.5 py-2">Index</th>
                <th className="px-3.5 py-2">SHA-256</th>
                <th className="px-3.5 py-2 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#e4e4e7]">
              {docs.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-4 py-10 text-center text-[12.5px] text-[#71717a]">
                    No documents indexed yet.
                  </td>
                </tr>
              ) : (
                docs.map((doc) => {
                  const ext = getExt(doc.filename);
                  return (
                    <tr key={doc.document_id} className="transition-colors hover:bg-[#f4f4f5]/75">
                      <td className="max-w-[280px] truncate px-3.5 py-2.5 font-medium text-[#09090b]" title={doc.filename}>
                        {doc.filename}
                      </td>
                      <td className="whitespace-nowrap px-3.5 py-2.5">
                        <span className={`font-mono-data inline-flex rounded border px-1.5 py-0.5 text-[10px] font-semibold ${extTone(ext)}`}>
                          {ext}
                        </span>
                      </td>
                      <td className="font-mono-data whitespace-nowrap px-3.5 py-2.5 text-right text-[11.5px] text-[#52525b]">
                        {formatBytes(doc.size_bytes)}
                      </td>
                      <td className="font-mono-data whitespace-nowrap px-3.5 py-2.5 text-right text-[11.5px] font-medium text-[#09090b]">
                        {doc.chunk_count}
                      </td>
                      <td className="whitespace-nowrap px-3.5 py-2.5">
                        <Badge tone={doc.embedded ? "green" : "neutral"} dot>
                          {doc.embedded ? "768d" : "BM25"}
                        </Badge>
                      </td>
                      <td className="whitespace-nowrap px-3.5 py-2.5">
                        <button
                          type="button"
                          onClick={() => void copySha(doc.sha256, doc.document_id)}
                          title={doc.sha256}
                          className="btn-press font-mono-data inline-flex items-center gap-1 rounded border border-[#e4e4e7] bg-[#fafafa] px-1.5 py-0.5 text-[11px] text-[#52525b] hover:border-[#d4d4d8] hover:text-[#09090b]"
                        >
                          {copiedId === doc.document_id ? (
                            <><CheckIcon className="h-3 w-3 text-[#166534]" /><span className="text-[#166534]">Copied</span></>
                          ) : (
                            <>{doc.sha256.slice(0, 10)}…<CopyIcon className="h-3 w-3" /></>
                          )}
                        </button>
                      </td>
                      <td className="whitespace-nowrap px-3.5 py-2.5 text-right">
                        {confirmDeleteId === doc.document_id ? (
                          <div className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => void removeDoc(doc.document_id)}
                              className="btn-press rounded border border-[#fecaca] bg-[#fef2f2] px-2 py-0.5 text-[11px] font-medium text-[#991b1b] hover:bg-[#fee2e2]"
                            >
                              Confirm
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(null)}
                              className="btn-press btn-ghost px-1.5 py-0.5 text-[11px]"
                            >
                              Cancel
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            disabled={isReviewer}
                            onClick={() => setConfirmDeleteId(doc.document_id)}
                            aria-label={`Delete ${doc.filename}`}
                            className="btn-press btn-ghost inline-flex p-1 text-[#71717a] hover:bg-[#fef2f2] hover:text-[#991b1b]"
                          >
                            <TrashIcon className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
