import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type FormEvent,
} from "react";
import { Badge } from "../components/Badge";
import { CloseIcon, SearchIcon } from "../components/Icons";
import { runWorker } from "../services/api";
import type { KnowledgeDoc, RagChunk, Session } from "../types/api";

interface KnowledgePageProps {
  session: Session;
  onAskWorkbench: (prompt: string) => void;
}

const STORAGE_KEY = "localcodex.knowledge.docs";

function loadDocs(): KnowledgeDoc[] {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as KnowledgeDoc[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function KnowledgePage({ session, onAskWorkbench }: KnowledgePageProps) {
  const isReviewer = session.role === "reviewer";
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [docs, setDocs] = useState<KnowledgeDoc[]>(() => loadDocs());
  const [dragging, setDragging] = useState(false);
  const [indexing, setIndexing] = useState(false);
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [results, setResults] = useState<RagChunk[] | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(docs));
    } catch {
      // ignore storage quota errors
    }
  }, [docs]);

  const allChunks = useMemo(
    () => docs.flatMap((d) => d.chunks),
    [docs],
  );

  async function ingestFiles(files: FileList | File[]) {
    if (isReviewer || indexing) return;
    const list = Array.from(files);
    if (list.length === 0) return;

    setError("");
    setIndexing(true);
    try {
      const added: KnowledgeDoc[] = [];
      for (const file of list) {
        const text = await file.text();
        if (!text.trim()) continue;
        const res = await runWorker(session.token, {
          worker: "rag",
          action: "chunk",
          args: {
            text: text.slice(0, 200_000),
            document_id: file.name,
            page_no: 1,
            max_chars: 900,
          },
        });
        const payload = (res.result ?? {}) as { chunks?: RagChunk[] };
        const chunks = Array.isArray(payload.chunks) ? payload.chunks : [];
        added.push({
          id: `${file.name}-${Date.now()}`,
          name: file.name,
          sizeBytes: file.size,
          addedAt: new Date().toLocaleTimeString(),
          chunks,
        });
      }
      if (added.length === 0) {
        setError("No readable text found in the uploaded file(s).");
      } else {
        setDocs((prev) => [...added, ...prev]);
        setResults(null);
      }
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to chunk and index file.",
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
    if (!q || allChunks.length === 0 || isReviewer) return;

    setError("");
    setSearching(true);
    try {
      const res = await runWorker(session.token, {
        worker: "rag",
        action: "hybrid_search",
        args: {
          query: q,
          chunks: allChunks,
          top_k: 6,
        },
      });
      const payload = (res.result ?? {}) as { hits?: RagChunk[]; results?: RagChunk[] };
      const list = Array.isArray(payload.hits)
        ? payload.hits
        : Array.isArray(payload.results)
          ? payload.results
          : [];
      setResults(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Hybrid search failed.");
    } finally {
      setSearching(false);
    }
  }

  function removeDoc(id: string) {
    setDocs((prev) => prev.filter((d) => d.id !== id));
    setResults(null);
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
      <header className="animate-enter space-y-2">
        <h1 className="font-editorial text-[34px] text-[#111111]">
          Knowledge Base
        </h1>
        <p className="text-[14px] text-[#787774]">
          Upload SOPs, manuals, logs, or inspection notes locally for RAG
          chunking and hybrid search. Nothing leaves this device.
        </p>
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
            ? "Chunking and indexing locally..."
            : "Drop documents here to index into local RAG"}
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
            Hybrid Search
          </h2>
          <span className="font-mono-data text-[11px] text-[#9b9a97]">
            {docs.length} docs · {allChunks.length} chunks indexed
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
            disabled={isReviewer || allChunks.length === 0}
            placeholder={
              allChunks.length === 0
                ? "Upload at least one document above to search..."
                : "Search SOPs, equipment tags, thresholds, or notes..."
            }
            className="w-full bg-transparent text-[14px] text-[#111111] placeholder-[#9b9a97] outline-none disabled:cursor-not-allowed"
          />
          <button
            type="submit"
            disabled={isReviewer || searching || !query.trim() || allChunks.length === 0}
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

      {/* Indexed Document Library */}
      {docs.length > 0 && (
        <section className="space-y-3">
          <h2 className="text-[13px] font-semibold uppercase tracking-[0.06em] text-[#787774]">
            Indexed Documents
          </h2>
          <div className="surface-card divide-y divide-[#eaeaea] overflow-hidden">
            {docs.map((doc) => (
              <div
                key={doc.id}
                className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5"
              >
                <div className="min-w-0">
                  <div className="truncate text-[13px] font-medium text-[#111111]">
                    {doc.name}
                  </div>
                  <div className="font-mono-data text-[11px] text-[#9b9a97]">
                    {formatBytes(doc.sizeBytes)} · {doc.chunks.length} chunks ·{" "}
                    {doc.addedAt}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  {doc.chunks[0] && (
                    <button
                      type="button"
                      onClick={() => sendChunkToWorkbench(doc.chunks[0])}
                      className="btn-press btn-secondary px-2.5 py-1 text-[11px] font-medium"
                    >
                      Send to Workbench
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => removeDoc(doc.id)}
                    aria-label={`Remove ${doc.name}`}
                    className="btn-press btn-ghost p-1.5 hover:bg-[#fdebeb] hover:text-[#9f2f2d]"
                  >
                    <CloseIcon className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
