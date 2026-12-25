import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type DragEvent,
  type FormEvent,
} from "react";
import { Badge } from "../components/Badge";
import { CloseIcon, RefreshIcon, SearchIcon } from "../components/Icons";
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

export function KnowledgePage({ session, onAskWorkbench }: KnowledgePageProps) {
  const isReviewer = session.role === "reviewer";
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [docs, setDocs] = useState<StoredDoc[]>([]);
  const [dragging, setDragging] = useState(false);
  const [indexing, setIndexing] = useState(false);
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [results, setResults] = useState<RagChunk[] | null>(null);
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

  const totalChunks = docs.reduce((sum, d) => sum + d.chunk_count, 0);

  async function ingestFiles(files: FileList | File[]) {
    if (isReviewer || indexing) return;
    const list = Array.from(files);
    if (list.length === 0) return;

    setError("");
    setIndexing(true);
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
      }
      setResults(null);
      await refreshDocs();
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
      setResults(null);
      await refreshDocs();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to delete document.");
    }
  }

  function sendChunkToWorkbench(chunk: RagChunk) {
    const body = chunk.content || chunk.text || "";
    const prompt = [
      `Using this excerpt from local document "${chunk.document_id}":`,
      "",
      `> ${body}`,
      "",
      query.trim()
        ? `Answer the following question: ${query.trim()}`
        : "Summarize the key findings, tags, and action items from this excerpt.",
    ].join("\n");
    onAskWorkbench(prompt);
  }

  return (
    <div className="space-y-10">
      <header className="animate-enter flex flex-wrap items-end justify-between gap-4">
        <div className="space-y-2">
          <h1 className="font-editorial text-[34px] text-[#111111]">
            Knowledge Base
          </h1>
          <p className="text-[14px] text-[#787774]">
            Persistent local SQLite + Ollama 768-dim vector RAG (`nomic-embed-text`).
            Nothing leaves this device.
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

      {isReviewer && (
        <div className="rounded-lg border border-[#efe2ba] bg-[#fbf3db] px-4 py-3 text-[13px] text-[#956400]">
          Reviewer role is read-only — document indexing and worker search are
          disabled.
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="rounded-lg border border-[#f4d4d4] bg-[#fdebeb] px-4 py-3 text-[13px] text-[#9f2f2d]"
        >
          {error}
        </div>
      )}

      {/* Upload Dropzone */}
      <div
        onDragOver={(e) => {
          e.preventDefault();
          if (!isReviewer) setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={handleDrop}
        className={`surface-card animate-enter stagger-1 flex flex-col items-center justify-center gap-3 border-dashed p-10 text-center ${
          dragging ? "border-[#1f6c9f] bg-[#e1f3fe]/25" : "border-[#d8d7d2]"
        }`}
      >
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
        <div className="text-[14px] font-medium text-[#111111]">
          {indexing
            ? "Chunking, embedding & saving to SQLite..."
            : "Drop documents here to persist in local RAG"}
        </div>
        <p className="text-[12px] text-[#787774]">
          Supports .txt, .md, .csv, .json, .log, .yaml, .py, .sql
        </p>
        <button
          type="button"
          disabled={isReviewer || indexing}
          onClick={() => fileInputRef.current?.click()}
          className="btn-press btn-primary mt-1 px-4 py-2 text-[12px] font-medium"
        >
          {indexing ? "Indexing..." : "Choose files"}
        </button>
      </div>

      {/* Hybrid Search */}
      <section className="animate-enter stagger-2 space-y-4">
        <div className="flex items-baseline justify-between">
          <h2 className="text-[13px] font-semibold uppercase tracking-[0.06em] text-[#787774]">
            Hybrid Vector + BM25 Search
          </h2>
          <span className="font-mono-data text-[11px] text-[#9b9a97]">
            {docs.length} docs · {totalChunks} chunks in SQLite
          </span>
        </div>

        <form
          onSubmit={(e) => void handleSearch(e)}
          className="surface-card flex items-center gap-2.5 px-4 py-2.5"
        >
          <SearchIcon className="h-4 w-4 shrink-0 text-[#9b9a97]" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            disabled={isReviewer || docs.length === 0}
            placeholder={
              docs.length === 0
                ? "Upload at least one document above to search..."
                : "Search SOPs, equipment tags, thresholds, or notes..."
            }
            className="w-full bg-transparent text-[14px] text-[#111111] placeholder-[#9b9a97] outline-none disabled:cursor-not-allowed"
          />
          <button
            type="submit"
            disabled={isReviewer || searching || !query.trim() || docs.length === 0}
            className="btn-press btn-primary shrink-0 px-3.5 py-1.5 text-[12px] font-medium"
          >
            {searching ? "Searching..." : "Search"}
          </button>
        </form>

        {results && (
          <div className="space-y-3">
            {results.length === 0 ? (
              <div className="surface-card p-6 text-center text-[13px] text-[#787774]">
                No matching chunks found for &ldquo;{query}&rdquo;.
              </div>
            ) : (
              results.map((chunk, idx) => (
                <article
                  key={`${chunk.chunk_id}-${idx}`}
                  className="surface-card space-y-2.5 p-5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge tone="blue">{chunk.document_id}</Badge>
                      {typeof chunk.score === "number" && (
                        <Badge tone="green">
                          score {chunk.score.toFixed(3)}
                        </Badge>
                      )}
                      {Array.isArray(chunk.tags) &&
                        chunk.tags.slice(0, 3).map((tag) => (
                          <Badge key={tag} tone="neutral">
                            {tag}
                          </Badge>
                        ))}
                    </div>
                    <button
                      type="button"
                      onClick={() => sendChunkToWorkbench(chunk)}
                      className="btn-press btn-secondary px-2.5 py-1 text-[11px] font-medium"
                    >
                      Ask Workbench
                    </button>
                  </div>
                  <p className="whitespace-pre-wrap text-[13px] leading-relaxed text-[#2f3437]">
                    {chunk.content || chunk.text || ""}
                  </p>
                </article>
              ))
            )}
          </div>
        )}
      </section>

      {/* Persisted Document Library */}
      {docs.length > 0 && (
        <section className="space-y-3">
          <h2 className="text-[13px] font-semibold uppercase tracking-[0.06em] text-[#787774]">
            Persisted Documents
          </h2>
          <div className="surface-card divide-y divide-[#eaeaea] overflow-hidden">
            {docs.map((doc) => (
              <div
                key={doc.document_id}
                className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="truncate text-[13px] font-medium text-[#111111]">
                      {doc.filename}
                    </span>
                    <Badge tone={doc.embedded ? "green" : "neutral"}>
                      {doc.embedded ? "Embedded · 768-dim" : "BM25"}
                    </Badge>
                  </div>
                  <div className="font-mono-data mt-0.5 text-[11px] text-[#9b9a97]">
                    {formatBytes(doc.size_bytes)} · {doc.chunk_count} chunks · sha256{" "}
                    {doc.sha256.slice(0, 12)}...
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => void removeDoc(doc.document_id)}
                  aria-label={`Remove ${doc.filename}`}
                  className="btn-press btn-ghost p-1.5 hover:bg-[#fdebeb] hover:text-[#9f2f2d]"
                >
                  <CloseIcon className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
