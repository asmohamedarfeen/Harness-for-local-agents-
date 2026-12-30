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
import { Badge, type BadgeTone } from "../components/Badge";
import { CitationDrawer } from "../components/CitationDrawer";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CloseIcon,
  CopyIcon,
  FileTextIcon,
  RefreshIcon,
  SearchIcon,
  TrashIcon,
  UploadIcon,
} from "../components/Icons";
import {
  backfillKbEmbeddings,
  clearKnowledgeBase,
  deleteKbDocument,
  getKbHealth,
  getKbStats,
  ingestKbFolder,
  listKbDocuments,
  listKbJobs,
  MAX_CLIENT_UPLOAD_BYTES,
  pickKbFolder,
  runWorker,
  type KbDocumentWithMeta,
  type RagHealthReport,
} from "../services/api";
import type {
  ClassificationLevel,
  KbCitation,
  KbIngestErrorBreakdown,
  KbIngestErrorEntry,
  KbIngestJob,
  KbStats,
  RagChunk,
  Session,
} from "../types/api";

interface KnowledgePageProps {
  session: Session;
  onAskWorkbench: (prompt: string) => void;
}

const PAGE_SIZE = 25;
const POLL_INTERVAL_MS = 2500;
const MAX_TEXT_CHARS = 200_000;
const BINARY_DOC_RE = /\.(pdf|xlsx|xlsm|xls|docx)$/i;

function formatApiError(err: unknown, fallback: string): string {
  const status =
    err && typeof err === "object" && "status" in err
      ? (err as { status?: number }).status
      : undefined;
  const msg = err instanceof Error ? err.message : fallback;
  if (status === 409 || /approval_required/i.test(msg)) {
    return `Approval required (HTTP 409): ${msg}. Confirm the action to proceed.`;
  }
  return msg || fallback;
}

const DEPARTMENTS = [
  "general",
  "operations",
  "safety",
  "maintenance",
  "procurement",
  "engineering",
  "executive",
] as const;

const CLASSIFICATIONS: readonly ClassificationLevel[] = [
  "public",
  "internal",
  "confidential",
  "restricted",
] as const;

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

function classificationTone(level?: string): BadgeTone {
  switch ((level || "").trim().toLowerCase()) {
    case "public":
      return "green";
    case "internal":
      return "blue";
    case "confidential":
      return "yellow";
    case "restricted":
      return "red";
    default:
      return "neutral";
  }
}

function jobStatusTone(status: KbIngestJob["status"]): BadgeTone {
  switch (status) {
    case "completed":
      return "green";
    case "pending":
    case "queued":
    case "running":
      return "blue";
    case "failed":
      return "red";
    case "cancelled":
    default:
      return "neutral";
  }
}

function isJobActive(status: KbIngestJob["status"]): boolean {
  return status === "pending" || status === "queued" || status === "running";
}

interface ClassifiedIngestError {
  file: string;
  error: string;
  reason: string;
  label: string;
  hint: string;
}

const REASON_TONES: Record<string, BadgeTone> = {
  scanned_no_text: "yellow",
  ocr_disabled: "yellow",
  invalid_pdf_header: "red",
  password_protected: "red",
  file_too_large: "yellow",
  ocr_failed: "red",
  unsupported_format: "neutral",
  extraction_error: "red",
};

function reasonBadgeTone(reason: string): BadgeTone {
  return REASON_TONES[reason] ?? "neutral";
}

function defaultHintForReason(reason: string): string {
  switch (reason) {
    case "scanned_no_text":
    case "ocr_disabled":
      return "Enable OCR fallback and re-ingest, or extract pages in OCR Studio.";
    case "invalid_pdf_header":
      return "Verify the file is a valid PDF (not HTML, corrupted, or misnamed) and re-export it.";
    case "password_protected":
      return "Remove password protection locally before re-ingesting.";
    case "file_too_large":
      return "Split the document into smaller files or compress it below the local size limit.";
    case "ocr_failed":
      return "Inspect the document in OCR Studio or verify the local OCR runtime is available.";
    case "unsupported_format":
      return "Convert the file to PDF, DOCX, XLSX, MD, TXT, CSV, LOG, or JSON before ingesting.";
    default:
      return "Check file integrity and readability, then try re-ingesting or opening it in OCR Studio.";
  }
}

function classifyIngestErrorClient(entry: KbIngestErrorEntry): ClassifiedIngestError {
  const file = entry.file || "unknown";
  const error = entry.error || "Unknown error";

  if (entry.reason && entry.reason_label) {
    return {
      file,
      error,
      reason: entry.reason,
      label: entry.reason_label,
      hint: entry.hint || defaultHintForReason(entry.reason),
    };
  }

  const msg = error.toLowerCase();
  if (msg.includes("password") || msg.includes("encrypted") || msg.includes("decrypt")) {
    return {
      file,
      error,
      reason: "password_protected",
      label: "Password-Protected PDF",
      hint: defaultHintForReason("password_protected"),
    };
  }
  if (msg.includes("ocr fallback is disabled") || msg.includes("ocr disabled")) {
    return {
      file,
      error,
      reason: "ocr_disabled",
      label: "OCR Disabled",
      hint: defaultHintForReason("ocr_disabled"),
    };
  }
  if (
    msg.includes("ocr failed") ||
    msg.includes("ocr error") ||
    msg.includes("tesseract") ||
    msg.includes("glm-ocr")
  ) {
    return {
      file,
      error,
      reason: "ocr_failed",
      label: "OCR Failed",
      hint: defaultHintForReason("ocr_failed"),
    };
  }
  if (
    msg.includes("scanned") ||
    msg.includes("no extractable text") ||
    msg.includes("no text layer") ||
    msg.includes("no text found") ||
    msg.includes("empty text")
  ) {
    return {
      file,
      error,
      reason: "scanned_no_text",
      label: "Scanned / No Text Layer",
      hint: defaultHintForReason("scanned_no_text"),
    };
  }
  if (
    msg.includes("invalid pdf") ||
    msg.includes("pdf header") ||
    msg.includes("not a pdf") ||
    msg.includes("malformed pdf") ||
    msg.includes("corrupt") ||
    msg.includes("eof marker")
  ) {
    return {
      file,
      error,
      reason: "invalid_pdf_header",
      label: "Invalid PDF Header",
      hint: defaultHintForReason("invalid_pdf_header"),
    };
  }
  if (
    msg.includes("too large") ||
    msg.includes("exceeds") ||
    msg.includes("size limit") ||
    msg.includes("max size")
  ) {
    return {
      file,
      error,
      reason: "file_too_large",
      label: "File Too Large",
      hint: defaultHintForReason("file_too_large"),
    };
  }
  if (
    msg.includes("unsupported") ||
    msg.includes("not supported") ||
    msg.includes("unknown format") ||
    msg.includes("extension")
  ) {
    return {
      file,
      error,
      reason: "unsupported_format",
      label: "Unsupported Format",
      hint: defaultHintForReason("unsupported_format"),
    };
  }
  return {
    file,
    error,
    reason: entry.reason || "extraction_error",
    label: entry.reason_label || "Extraction Error",
    hint: entry.hint || defaultHintForReason("extraction_error"),
  };
}

function buildErrorBreakdown(
  job: KbIngestJob,
  classified: ClassifiedIngestError[],
): KbIngestErrorBreakdown[] {
  if (Array.isArray(job.error_breakdown) && job.error_breakdown.length > 0) {
    return [...job.error_breakdown]
      .map((item) => ({
        ...item,
        hint: item.hint || defaultHintForReason(item.reason),
      }))
      .sort((a, b) => b.count - a.count);
  }
  const counts = new Map<string, KbIngestErrorBreakdown>();
  for (const item of classified) {
    const existing = counts.get(item.reason);
    if (existing) {
      existing.count += 1;
    } else {
      counts.set(item.reason, {
        reason: item.reason,
        label: item.label,
        count: 1,
        hint: item.hint,
      });
    }
  }
  return Array.from(counts.values()).sort((a, b) => b.count - a.count);
}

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

function chunkToCitation(chunk: RagChunk): KbCitation {
  const content =
    typeof chunk.content === "string"
      ? chunk.content
      : typeof chunk.text === "string"
        ? chunk.text
        : "";
  return {
    chunk_id: chunk.chunk_id,
    document_id: chunk.document_id,
    filename: typeof chunk.filename === "string" ? chunk.filename : chunk.document_id,
    page_no: typeof chunk.page_no === "number" ? chunk.page_no : undefined,
    content,
    snippet: typeof chunk.snippet === "string" ? chunk.snippet : content,
    tags: Array.isArray(chunk.tags)
      ? chunk.tags.filter((t): t is string => typeof t === "string")
      : [],
    score: typeof chunk.score === "number" ? chunk.score : undefined,
    bm25_score: typeof chunk.bm25_score === "number" ? chunk.bm25_score : undefined,
    vector_score: typeof chunk.vector_score === "number" ? chunk.vector_score : undefined,
    department: typeof chunk.department === "string" ? chunk.department : undefined,
    classification:
      typeof chunk.classification === "string" ? chunk.classification : undefined,
    sha256: typeof chunk.sha256 === "string" ? chunk.sha256 : undefined,
    tile_ref: typeof chunk.tile_ref === "string" ? chunk.tile_ref : null,
  };
}

export function KnowledgePage({ session, onAskWorkbench }: KnowledgePageProps) {
  const isReviewer = session.role === "reviewer";
  const fileRef = useRef<HTMLInputElement>(null);
  const hadActiveJobRef = useRef(false);

  // Documents & server-side pagination / filters
  const [docs, setDocs] = useState<KbDocumentWithMeta[]>([]);
  const [totalDocs, setTotalDocs] = useState(0);
  const [offset, setOffset] = useState(0);
  const [filterSearch, setFilterSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [filterDepartment, setFilterDepartment] = useState("");
  const [filterClassification, setFilterClassification] = useState("");
  const [loadingDocs, setLoadingDocs] = useState(false);

  // Server-side KB stats & RAG health surveillance
  const [kbStats, setKbStats] = useState<KbStats | null>(null);
  const [ragHealth, setRagHealth] = useState<RagHealthReport | null>(null);
  const [ragHealthError, setRagHealthError] = useState("");
  const [backfilling, setBackfilling] = useState(false);

  // Bulk folder ingest & live jobs
  const [ingestOpen, setIngestOpen] = useState(true);
  const [folderPath, setFolderPath] = useState("");
  const [pickingFolder, setPickingFolder] = useState(false);
  const [ingestDept, setIngestDept] = useState<string>("operations");
  const [ingestClass, setIngestClass] = useState<ClassificationLevel>("internal");
  const [recursive, setRecursive] = useState(true);
  const [ocrFallback, setOcrFallback] = useState(true);
  const [submittingIngest, setSubmittingIngest] = useState(false);
  const [jobs, setJobs] = useState<KbIngestJob[]>([]);
  const [expandedJobErrors, setExpandedJobErrors] = useState<Record<string, boolean>>({});
  const [jobErrorFilter, setJobErrorFilter] = useState<Record<string, string | null>>({});

  // Single-file dropzone
  const [dragging, setDragging] = useState(false);
  const [indexing, setIndexing] = useState(false);
  const [indexNote, setIndexNote] = useState("");

  // Live hybrid search
  const [query, setQuery] = useState("");
  const [activeQuery, setActiveQuery] = useState("");
  const [searchDept, setSearchDept] = useState("");
  const [searching, setSearching] = useState(false);
  const [results, setResults] = useState<RagChunk[] | null>(null);

  // Citation drawer
  const [citationOpen, setCitationOpen] = useState(false);
  const [activeCitation, setActiveCitation] = useState<KbCitation | null>(null);

  // Table UI state
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [confirmClearKb, setConfirmClearKb] = useState(false);
  const [clearingKb, setClearingKb] = useState(false);
  const [error, setError] = useState("");
  const [refreshError, setRefreshError] = useState("");
  const [truncationWarnings, setTruncationWarnings] = useState<string[]>([]);

  // Debounce document table search input
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearch(filterSearch.trim());
      setOffset(0);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [filterSearch]);

  const refreshStats = useCallback(async () => {
    try {
      const s = await getKbStats(session.token);
      setKbStats(s);
      setRefreshError((prev) => (prev.startsWith("Stats refresh failed:") ? "" : prev));
    } catch (err) {
      setRefreshError(
        `Stats refresh failed: ${formatApiError(err, "Unable to load knowledge base stats.")}`,
      );
    }
  }, [session.token]);

  const refreshHealth = useCallback(async () => {
    try {
      const h = await getKbHealth(session.token);
      setRagHealth(h);
      setRagHealthError("");
    } catch (err) {
      setRagHealthError(
        err instanceof Error ? err.message : "Health check unavailable.",
      );
    }
  }, [session.token]);

  const refreshDocs = useCallback(async () => {
    setLoadingDocs(true);
    try {
      const res = await listKbDocuments(session.token, {
        department: filterDepartment || undefined,
        classification: filterClassification || undefined,
        search: debouncedSearch || undefined,
        limit: PAGE_SIZE,
        offset,
      });
      const list = Array.isArray(res.documents) ? res.documents : [];
      const total = typeof res.total === "number" ? res.total : list.length;
      setDocs(list);
      setTotalDocs(total);
    } catch (err) {
      setError(formatApiError(err, "Failed to load documents."));
    } finally {
      setLoadingDocs(false);
    }
  }, [session.token, filterDepartment, filterClassification, debouncedSearch, offset]);

  const refreshJobs = useCallback(async () => {
    try {
      const res = await listKbJobs(session.token, 10);
      setJobs(Array.isArray(res.jobs) ? res.jobs : []);
      setRefreshError((prev) => (prev.startsWith("Jobs refresh failed:") ? "" : prev));
    } catch (err) {
      setRefreshError(
        `Jobs refresh failed: ${formatApiError(err, "Unable to load ingest jobs.")}`,
      );
    }
  }, [session.token]);

  const refreshAll = useCallback(async () => {
    await Promise.all([refreshDocs(), refreshStats(), refreshHealth(), refreshJobs()]);
  }, [refreshDocs, refreshStats, refreshHealth, refreshJobs]);

  useEffect(() => {
    void refreshDocs();
  }, [refreshDocs]);

  useEffect(() => {
    void refreshStats();
    void refreshHealth();
    void refreshJobs();
  }, [refreshStats, refreshHealth, refreshJobs]);

  const hasActiveJob = useMemo(
    () => jobs.some((job) => isJobActive(job.status)),
    [jobs],
  );

  // Auto-poll jobs every 2.5s only while a job is pending/queued/running
  useEffect(() => {
    if (hasActiveJob) {
      hadActiveJobRef.current = true;
      const interval = window.setInterval(() => {
        void refreshJobs();
      }, POLL_INTERVAL_MS);
      return () => window.clearInterval(interval);
    }
    if (hadActiveJobRef.current) {
      hadActiveJobRef.current = false;
      void refreshDocs();
      void refreshStats();
    }
    return undefined;
  }, [hasActiveJob, refreshJobs, refreshDocs, refreshStats]);

  const maxScore = useMemo(() => {
    if (!results?.length) return 1;
    const m = Math.max(...results.map((r) => (typeof r.score === "number" ? r.score : 0)));
    return m > 0 ? m : 1;
  }, [results]);

  const hasKbDocs = (kbStats?.documents ?? totalDocs) > 0;
  const pageStart = totalDocs === 0 ? 0 : offset + 1;
  const pageEnd = totalDocs === 0 ? 0 : Math.min(offset + docs.length, totalDocs);
  const canPrev = offset > 0;
  const canNext = offset + PAGE_SIZE < totalDocs;
  const hasFilters = Boolean(filterSearch.trim() || filterDepartment || filterClassification);

  async function handlePickFolder() {
    if (isReviewer || submittingIngest || pickingFolder) return;
    setError("");
    setPickingFolder(true);
    try {
      const res = await pickKbFolder(session.token);
      if (!res.cancelled && res.path) {
        setFolderPath(res.path);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to open folder picker.");
    } finally {
      setPickingFolder(false);
    }
  }

  async function handleIngestFolder(e: FormEvent) {
    e.preventDefault();
    const cleaned = folderPath.trim();
    if (isReviewer || submittingIngest || !cleaned) return;
    setError("");
    setIndexNote("");
    setSubmittingIngest(true);
    try {
      const job = await ingestKbFolder(session.token, {
        folder_path: cleaned,
        department: ingestDept,
        classification: ingestClass,
        recursive,
        embed: true,
        ocr_fallback: ocrFallback,
        approved: true,
      });
      setFolderPath("");
      setIndexNote(
        job.status === "completed"
          ? `Ingested ${job.indexed_files} file(s) (${job.skipped_files} dedup skipped)`
          : `Queued bulk ingest job ${job.job_id.slice(0, 8)}…`,
      );
      setJobs((prev) => [job, ...prev.filter((j) => j.job_id !== job.job_id)].slice(0, 10));
      if (job.status === "completed" || job.status === "failed") {
        await refreshAll();
      } else {
        void refreshJobs();
      }
    } catch (err) {
      setError(formatApiError(err, "Failed to start bulk folder ingest."));
    } finally {
      setSubmittingIngest(false);
    }
  }

  async function ingestFiles(files: FileList | File[]) {
    if (isReviewer || indexing) return;
    const list = Array.from(files);
    if (!list.length) return;
    setError("");
    setIndexNote("");
    setTruncationWarnings([]);
    setIndexing(true);
    let count = 0;
    const truncated: string[] = [];
    try {
      for (const file of list) {
        if (file.size > MAX_CLIENT_UPLOAD_BYTES) {
          throw new Error(
            `"${file.name}" (${formatBytes(file.size)}) exceeds the ${Math.round(MAX_CLIENT_UPLOAD_BYTES / (1024 * 1024))} MB local limit.`,
          );
        }
        if (BINARY_DOC_RE.test(file.name)) {
          const content_b64 = await readFileAsBase64(file);
          await runWorker(session.token, {
            worker: "rag",
            action: "index_file",
            approved: true,
            args: {
              document_id: file.name,
              filename: file.name,
              content_b64,
              page_no: 1,
              max_chars: 900,
              embed: true,
              department: ingestDept,
              classification: ingestClass,
            },
          });
          count++;
        } else {
          const text = await file.text();
          if (!text.trim()) continue;
          if (text.length > MAX_TEXT_CHARS) {
            truncated.push(
              `${file.name} (${text.length.toLocaleString()} chars truncated to ${MAX_TEXT_CHARS.toLocaleString()} chars)`,
            );
          }
          await runWorker(session.token, {
            worker: "rag",
            action: "index_doc",
            approved: true,
            args: {
              text: text.slice(0, MAX_TEXT_CHARS),
              document_id: file.name,
              filename: file.name,
              page_no: 1,
              max_chars: 900,
              embed: true,
              department: ingestDept,
              classification: ingestClass,
            },
          });
          count++;
        }
      }
      if (truncated.length > 0) {
        setTruncationWarnings(truncated);
      }
      setResults(null);
      if (offset !== 0) {
        setOffset(0);
      } else {
        await refreshDocs();
      }
      await refreshStats();
      if (count > 0) {
        setIndexNote(`Indexed ${count} ${count === 1 ? "doc" : "docs"} (${ingestDept} · ${ingestClass})`);
      }
    } catch (err) {
      setError(formatApiError(err, "Failed to index document."));
    } finally {
      setIndexing(false);
    }
  }

  async function handleSearch(e: FormEvent) {
    e.preventDefault();
    const q = query.trim();
    if (!q || !hasKbDocs) return;
    setError("");
    setSearching(true);
    setActiveQuery(q);
    try {
      const args: Record<string, unknown> = { query: q, top_k: 6 };
      if (searchDept) {
        args.department = searchDept;
      }
      const res = await runWorker(session.token, {
        worker: "rag",
        action: "hybrid_search",
        args,
      });
      const payload = (res.result ?? {}) as { hits?: RagChunk[] };
      setResults(Array.isArray(payload.hits) ? payload.hits : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Search failed.");
    } finally {
      setSearching(false);
    }
  }

  async function removeDoc(docId: string) {
    if (isReviewer) return;
    try {
      await deleteKbDocument(session.token, docId, true);
      setConfirmDeleteId(null);
      setResults(null);
      if (docs.length === 1 && offset > 0) {
        setOffset((prev) => Math.max(0, prev - PAGE_SIZE));
      } else {
        await refreshDocs();
      }
      await refreshStats();
      await refreshHealth();
    } catch (err) {
      setError(formatApiError(err, "Failed to delete document."));
    }
  }

  async function handleBackfillEmbeddings() {
    if (isReviewer || backfilling) return;
    setError("");
    setIndexNote("");
    setBackfilling(true);
    try {
      const res = await backfillKbEmbeddings(session.token, { approved: true });
      const payload = (res.result ?? {}) as Record<string, unknown>;
      const embeddedCount =
        typeof payload.embedded_docs === "number"
          ? payload.embedded_docs
          : typeof payload.updated_docs === "number"
            ? payload.updated_docs
            : typeof payload.backfilled === "number"
              ? payload.backfilled
              : undefined;
      const chunksCount =
        typeof payload.embedded_chunks === "number"
          ? payload.embedded_chunks
          : typeof payload.chunks_embedded === "number"
            ? payload.chunks_embedded
            : undefined;
      const failedCount =
        typeof payload.failed_docs === "number"
          ? payload.failed_docs
          : typeof payload.failed === "number"
            ? payload.failed
            : undefined;
      const parts: string[] = [];
      if (embeddedCount !== undefined) parts.push(`${embeddedCount} doc(s) embedded`);
      if (chunksCount !== undefined) parts.push(`${chunksCount} chunk(s)`);
      if (failedCount !== undefined && failedCount > 0) parts.push(`${failedCount} failed`);
      const summary = parts.length > 0 ? ` (${parts.join(", ")})` : "";
      setIndexNote(`Embedding backfill completed${summary}.`);
      await refreshAll();
    } catch (err) {
      const status =
        err && typeof err === "object" && "status" in err
          ? (err as { status?: number }).status
          : undefined;
      if (status === 403) {
        setError("Permission denied (HTTP 403): Admin or engineer role is required to backfill embeddings.");
      } else if (status === 409) {
        setError(formatApiError(err, "Embedding backfill requires approval or conflicts with an active operation."));
      } else {
        setError(formatApiError(err, "Embedding backfill failed."));
      }
    } finally {
      setBackfilling(false);
    }
  }

  async function copySha(sha: string, docId: string) {
    try {
      await navigator.clipboard.writeText(sha);
      setCopiedId(docId);
      window.setTimeout(() => setCopiedId(null), 1500);
    } catch {
      /* ignore */
    }
  }

  function openCitation(chunk: RagChunk) {
    setActiveCitation(chunkToCitation(chunk));
    setCitationOpen(true);
  }

  function toggleJobErrors(jobId: string) {
    setExpandedJobErrors((prev) => ({ ...prev, [jobId]: !prev[jobId] }));
  }

  async function handleClearKb() {
    if (session.role !== "admin" || clearingKb) return;
    setError("");
    setIndexNote("");
    setClearingKb(true);
    try {
      const res = await clearKnowledgeBase(session.token, true, true);
      setConfirmClearKb(false);
      setResults(null);
      setExpandedJobErrors({});
      setJobErrorFilter({});
      setOffset(0);
      setIndexNote(
        `Cleared knowledge base (${res.deleted_documents} doc(s), ${res.deleted_chunks} chunk(s), ${res.deleted_jobs} job(s) removed).`,
      );
      await refreshAll();
    } catch (err) {
      setError(formatApiError(err, "Failed to clear knowledge base."));
    } finally {
      setClearingKb(false);
    }
  }

  return (
    <div className="animate-enter space-y-4">
      {/* Compact header + inline telemetry pills */}
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-[20px] font-semibold tracking-[-0.025em] text-[#09090b]">
          Knowledge
        </h1>
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-mono-data inline-flex items-center gap-1.5 rounded-md border border-[#e4e4e7] bg-white px-2 py-1 text-[11px] text-[#27272a]">
              <strong className="font-semibold text-[#09090b] tabular-nums">
                {totalDocs}
              </strong>
              <span className="text-[#71717a]">docs</span>
            </span>
            <span className="font-mono-data inline-flex items-center gap-1.5 rounded-md border border-[#e4e4e7] bg-white px-2 py-1 text-[11px] text-[#27272a]">
              <strong className="font-semibold text-[#09090b] tabular-nums">
                {kbStats?.chunks ?? 0}
              </strong>
              <span className="text-[#71717a]">chunks</span>
            </span>
            <Badge
              tone={kbStats?.fts5_enabled ? "green" : "neutral"}
              size="md"
              dot
              className="font-mono-data text-[11px]"
            >
              {kbStats === null
                ? "FTS5 …"
                : kbStats.fts5_enabled
                  ? "FTS5 Indexed"
                  : "FTS5 Off"}
            </Badge>
          </div>
          <button
            type="button"
            onClick={() => void refreshAll()}
            className="btn-press btn-secondary inline-flex items-center gap-1.5 px-2.5 py-1 text-[12px] font-medium"
          >
            <RefreshIcon className="h-3.5 w-3.5" />
            Refresh
          </button>
          {session.role === "admin" && (
            <button
              type="button"
              onClick={() => setConfirmClearKb(true)}
              disabled={clearingKb || ((kbStats?.documents ?? totalDocs) === 0 && jobs.length === 0)}
              className="btn-press inline-flex items-center gap-1.5 rounded-md border border-[#fecaca] bg-[#fef2f2] px-2.5 py-1 text-[12px] font-medium text-[#991b1b] transition-colors hover:bg-[#fee2e2] disabled:cursor-not-allowed disabled:opacity-50"
            >
              <TrashIcon className="h-3.5 w-3.5" />
              Clear KB
            </button>
          )}
        </div>
      </header>

      {confirmClearKb && (
        <div
          role="alertdialog"
          aria-label="Confirm clearing knowledge base"
          className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-[#fecaca] bg-[#fef2f2] px-3.5 py-2.5 text-[12px] text-[#991b1b]"
        >
          <span>
            Delete <strong>all {kbStats?.documents ?? totalDocs} document(s)</strong>,{" "}
            <strong>{kbStats?.chunks ?? 0} chunk(s)</strong>, and{" "}
            <strong>{jobs.length} ingest job record(s)</strong> from the local knowledge base? This cannot be undone.
          </span>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => setConfirmClearKb(false)}
              disabled={clearingKb}
              className="btn-press btn-secondary px-2.5 py-1 text-[11.5px] font-medium"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => void handleClearKb()}
              disabled={clearingKb}
              className="btn-press rounded-md bg-[#b91c1c] px-2.5 py-1 text-[11.5px] font-medium text-white transition-colors hover:bg-[#991b1b] disabled:opacity-50"
            >
              {clearingKb ? "Deleting..." : "Delete Everything"}
            </button>
          </div>
        </div>
      )}

      {/* RAG Health Surveillance Strip */}
      <section
        aria-label="RAG health summary"
        className="flex flex-wrap items-center justify-between gap-2.5 rounded-md border border-[#e4e4e7] bg-white px-3.5 py-2 text-[11.5px]"
      >
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-mono-data text-[10.5px] font-semibold uppercase tracking-wide text-[#71717a]">
            RAG Health
          </span>
          {ragHealth ? (
            <>
              <span className="font-mono-data inline-flex items-center gap-1 rounded border border-[#e4e4e7] bg-[#fafafa] px-2 py-0.5 text-[#27272a] tabular-nums">
                <span className="text-[#71717a]">Embedded</span>
                <strong className="font-semibold text-[#166534]">
                  {ragHealth.embedded_docs}/{ragHealth.total_docs}
                </strong>
              </span>
              <span
                className={`font-mono-data inline-flex items-center gap-1 rounded border px-2 py-0.5 tabular-nums ${
                  ragHealth.degraded_bm25_docs > 0
                    ? "border-[#fde68a] bg-[#fffbeb] text-[#92400e]"
                    : "border-[#e4e4e7] bg-[#fafafa] text-[#27272a]"
                }`}
              >
                <span>BM25-degraded</span>
                <strong className="font-semibold">{ragHealth.degraded_bm25_docs}</strong>
              </span>
              <span className="font-mono-data inline-flex items-center gap-1 rounded border border-[#e4e4e7] bg-[#fafafa] px-2 py-0.5 text-[#27272a]">
                <span className="text-[#71717a]">Models</span>
                <strong className="font-medium text-[#09090b]">
                  {ragHealth.embedding_models.length > 0
                    ? ragHealth.embedding_models.join(", ")
                    : "none"}
                </strong>
              </span>
              <span className="font-mono-data inline-flex items-center gap-1 rounded border border-[#e4e4e7] bg-[#fafafa] px-2 py-0.5 text-[#27272a]">
                <span className="text-[#71717a]">Dims</span>
                <strong className="font-medium text-[#09090b]">
                  {ragHealth.embedding_dims.length > 0
                    ? ragHealth.embedding_dims.map((d) => `${d}d`).join(", ")
                    : "—"}
                </strong>
              </span>
              {ragHealth.model_drift_detected && (
                <Badge tone="yellow" size="sm" dot className="font-mono-data">
                  Model drift detected
                </Badge>
              )}
              {ragHealth.degraded_bm25_docs > 0 && (
                <Badge tone="yellow" size="sm" dot className="font-mono-data">
                  {ragHealth.degraded_bm25_docs} BM25-only
                </Badge>
              )}
            </>
          ) : ragHealthError ? (
            <Badge tone="yellow" size="sm" dot className="font-mono-data">
              Health unavailable
            </Badge>
          ) : (
            <span className="font-mono-data text-[#a1a1aa]">Checking index health…</span>
          )}
        </div>
        {!isReviewer && (
          <button
            type="button"
            onClick={() => void handleBackfillEmbeddings()}
            disabled={backfilling}
            className="btn-press btn-secondary inline-flex items-center gap-1.5 px-2.5 py-1 text-[11.5px] font-medium disabled:cursor-not-allowed disabled:opacity-50"
            title="Re-embed unembedded or mismatched documents with the active embedding model"
          >
            <RefreshIcon className={`h-3.5 w-3.5 ${backfilling ? "animate-spin" : ""}`} />
            {backfilling ? "Backfilling…" : "Backfill Embeddings"}
          </button>
        )}
      </section>

      {isReviewer && (
        <div className="rounded-md border border-[#fde68a] bg-[#fffbeb] px-3 py-2 text-[12px] text-[#92400e]">
          Read-only reviewer mode. Bulk folder ingest, file upload, and document deletion are disabled.
        </div>
      )}
      {error && (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 rounded-md border border-[#fecaca] bg-[#fef2f2] px-3 py-2 text-[12px] text-[#991b1b]"
        >
          <span>{error}</span>
          <button
            type="button"
            onClick={() => setError("")}
            aria-label="Dismiss error"
            className="shrink-0 hover:opacity-70"
          >
            <CloseIcon className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
      {refreshError && (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 rounded-md border border-[#fde68a] bg-[#fffbeb] px-3 py-2 text-[12px] text-[#92400e]"
        >
          <span>{refreshError}</span>
          <button
            type="button"
            onClick={() => setRefreshError("")}
            aria-label="Dismiss refresh warning"
            className="shrink-0 hover:opacity-70"
          >
            <CloseIcon className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
      {truncationWarnings.length > 0 && (
        <div
          role="alert"
          className="flex items-start justify-between gap-2 rounded-md border border-[#fde68a] bg-[#fffbeb] px-3 py-2 text-[12px] text-[#92400e]"
        >
          <div className="space-y-0.5">
            <strong className="font-semibold">Text truncated before indexing ({MAX_TEXT_CHARS.toLocaleString()} char limit):</strong>
            <ul className="list-disc pl-4">
              {truncationWarnings.map((w) => (
                <li key={w} className="font-mono-data text-[11.5px]">{w}</li>
              ))}
            </ul>
          </div>
          <button
            type="button"
            onClick={() => setTruncationWarnings([])}
            aria-label="Dismiss truncation warning"
            className="shrink-0 hover:opacity-70"
          >
            <CloseIcon className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
      {indexNote && (
        <div className="flex items-center justify-between rounded-md border border-[#bbf7d0] bg-[#f0fdf4] px-3 py-2 text-[12px] text-[#166534]">
          <span className="inline-flex items-center gap-1.5">
            <CheckIcon className="h-3.5 w-3.5" />
            {indexNote}
          </span>
          <button
            type="button"
            onClick={() => setIndexNote("")}
            aria-label="Dismiss"
            className="hover:opacity-70"
          >
            <CloseIcon className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Bulk Folder Ingest Card + Live Jobs Strip */}
      <section className="surface-card overflow-hidden" aria-label="Bulk folder ingest">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#e4e4e7] bg-[#fafafa] px-3.5 py-2">
          <div className="flex items-center gap-2">
            <span className="flex h-5 w-5 items-center justify-center rounded border border-[#e4e4e7] bg-white text-[#52525b]">
              <FileTextIcon className="h-3 w-3" />
            </span>
            <h2 className="text-[12.5px] font-semibold tracking-[-0.015em] text-[#09090b]">
              Bulk Folder Ingest
            </h2>
            {isReviewer && (
              <Badge tone="yellow" size="sm" dot>
                Disabled for reviewer
              </Badge>
            )}
            {hasActiveJob && (
              <Badge tone="blue" size="sm" dot pulse>
                Syncing jobs
              </Badge>
            )}
          </div>
          <button
            type="button"
            onClick={() => setIngestOpen((prev) => !prev)}
            className="btn-press btn-ghost inline-flex items-center gap-1 px-1.5 py-0.5 text-[11px] font-medium text-[#52525b]"
            aria-expanded={ingestOpen}
          >
            {ingestOpen ? "Collapse" : "Expand"}
            {ingestOpen ? (
              <ChevronUpIcon className="h-3.5 w-3.5" />
            ) : (
              <ChevronDownIcon className="h-3.5 w-3.5" />
            )}
          </button>
        </div>

        {ingestOpen && (
          <div className="space-y-3 p-3.5">
            <form
              onSubmit={(e) => void handleIngestFolder(e)}
              className="grid grid-cols-1 gap-2.5 lg:grid-cols-[1fr_140px_140px_auto] lg:items-end"
            >
              <div className="space-y-1">
                <span className="block text-[10.5px] font-semibold uppercase tracking-wide text-[#71717a]">
                  Local Folder
                </span>
                <div className="flex h-8 w-full items-center gap-1.5 rounded-md border border-[#d4d4d8] bg-white pl-2.5 pr-1 transition-colors">
                  <span
                    title={folderPath || undefined}
                    className={`font-mono-data min-w-0 flex-1 truncate text-[12px] ${
                      folderPath ? "text-[#09090b]" : "text-[#a1a1aa]"
                    }`}
                  >
                    {folderPath || "No folder selected"}
                  </span>
                  {folderPath && (
                    <button
                      type="button"
                      onClick={() => setFolderPath("")}
                      disabled={isReviewer || submittingIngest || pickingFolder}
                      aria-label="Clear selected folder"
                      className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-[#71717a] transition-colors hover:bg-[#f4f4f5] hover:text-[#09090b] disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <CloseIcon className="h-3 w-3" />
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void handlePickFolder()}
                    disabled={isReviewer || submittingIngest || pickingFolder}
                    className="btn-press inline-flex h-6 shrink-0 items-center rounded border border-[#d4d4d8] bg-[#fafafa] px-2.5 text-[11px] font-medium text-[#27272a] transition-colors hover:bg-[#f4f4f5] disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {pickingFolder ? "Opening..." : folderPath ? "Change" : "Choose Folder"}
                  </button>
                </div>
              </div>

              <label className="space-y-1">
                <span className="block text-[10.5px] font-semibold uppercase tracking-wide text-[#71717a]">
                  Department
                </span>
                <select
                  value={ingestDept}
                  onChange={(e) => setIngestDept(e.target.value)}
                  disabled={isReviewer || submittingIngest}
                  aria-label="Ingest department"
                  className="h-8 w-full rounded-md border border-[#d4d4d8] bg-white px-2 text-[12px] text-[#09090b] capitalize outline-none transition-colors focus:border-[#09090b] disabled:cursor-not-allowed disabled:bg-[#f4f4f5] disabled:text-[#71717a]"
                >
                  {DEPARTMENTS.map((dept) => (
                    <option key={dept} value={dept}>
                      {dept}
                    </option>
                  ))}
                </select>
              </label>

              <label className="space-y-1">
                <span className="block text-[10.5px] font-semibold uppercase tracking-wide text-[#71717a]">
                  Classification
                </span>
                <select
                  value={ingestClass}
                  onChange={(e) => setIngestClass(e.target.value as ClassificationLevel)}
                  disabled={isReviewer || submittingIngest}
                  aria-label="Ingest classification"
                  className="h-8 w-full rounded-md border border-[#d4d4d8] bg-white px-2 text-[12px] text-[#09090b] capitalize outline-none transition-colors focus:border-[#09090b] disabled:cursor-not-allowed disabled:bg-[#f4f4f5] disabled:text-[#71717a]"
                >
                  {CLASSIFICATIONS.map((cls) => (
                    <option key={cls} value={cls}>
                      {cls}
                    </option>
                  ))}
                </select>
              </label>

              <button
                type="submit"
                disabled={isReviewer || submittingIngest || !folderPath.trim()}
                className="btn-press btn-primary h-8 shrink-0 px-3.5 text-[12px] font-medium disabled:opacity-50"
              >
                {submittingIngest ? "Starting..." : "Ingest Folder"}
              </button>

              <div className="flex flex-wrap items-center gap-4 pt-0.5 lg:col-span-4">
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-[12px] text-[#27272a]">
                  <input
                    type="checkbox"
                    checked={recursive}
                    onChange={(e) => setRecursive(e.target.checked)}
                    disabled={isReviewer || submittingIngest}
                    className="h-3.5 w-3.5 rounded border-[#d4d4d8] accent-[#09090b]"
                  />
                  <span>Recursive</span>
                </label>
                <label
                  className="inline-flex cursor-pointer items-center gap-1.5 text-[12px] text-[#27272a]"
                  title="Automatically run local OCR on scanned PDFs that lack an embedded text layer"
                >
                  <input
                    type="checkbox"
                    checked={ocrFallback}
                    onChange={(e) => setOcrFallback(e.target.checked)}
                    disabled={isReviewer || submittingIngest}
                    className="h-3.5 w-3.5 rounded border-[#d4d4d8] accent-[#09090b]"
                  />
                  <span>OCR fallback</span>
                  <span className="text-[11px] text-[#71717a]">(for scanned PDFs)</span>
                </label>
                <span className="text-[11px] text-[#71717a]">
                  Department & classification also tag single-file uploads below.
                </span>
              </div>
            </form>

            {/* Live Ingest Jobs strip */}
            {jobs.length > 0 && (
              <div className="space-y-1.5 border-t border-[#e4e4e7] pt-3">
                <div className="flex items-center justify-between">
                  <span className="font-mono-data text-[10.5px] font-semibold uppercase tracking-wide text-[#71717a]">
                    Recent Ingest Jobs ({jobs.length})
                  </span>
                  {hasActiveJob && (
                    <span className="font-mono-data text-[10.5px] text-[#1d4ed8]">
                      Auto-polling every 2.5s
                    </span>
                  )}
                </div>
                <div className="divide-y divide-[#e4e4e7] overflow-hidden rounded-md border border-[#e4e4e7] bg-[#fafafa]">
                  {jobs.map((job) => {
                    const total = Math.max(job.total_files, 1);
                    const pct = Math.max(
                      0,
                      Math.min(100, Math.round((job.processed_files / total) * 100)),
                    );
                    const errors = Array.isArray(job.errors) ? job.errors : [];
                    const showErrors = Boolean(expandedJobErrors[job.job_id]);
                    const active = isJobActive(job.status);
                    const pathLabel = job.folder_path || job.source_path || job.job_id;
                    return (
                      <div key={job.job_id} className="space-y-1.5 px-3 py-2 text-[11.5px]">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-2">
                            <Badge
                              tone={jobStatusTone(job.status)}
                              size="sm"
                              dot
                              pulse={active}
                              className="capitalize"
                            >
                              {job.status}
                            </Badge>
                            <span
                              title={pathLabel}
                              className="font-mono-data max-w-[260px] truncate text-[#09090b]"
                            >
                              {pathLabel}
                            </span>
                            {job.department && (
                              <Badge tone="neutral" size="sm" className="capitalize">
                                {job.department}
                              </Badge>
                            )}
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-mono-data rounded border border-[#e4e4e7] bg-white px-1.5 py-0.5 text-[10.5px] text-[#27272a] tabular-nums">
                              {job.processed_files}/{Math.max(job.total_files, 0)}
                            </span>
                            <Badge tone="green" size="sm" className="font-mono-data tabular-nums">
                              {job.indexed_files} indexed
                            </Badge>
                            <Badge tone="yellow" size="sm" className="font-mono-data tabular-nums">
                              {job.skipped_files} dedup skipped
                            </Badge>
                            {job.failed_files > 0 && (
                              <button
                                type="button"
                                onClick={() => toggleJobErrors(job.job_id)}
                                className="btn-press inline-flex items-center gap-1 rounded-md border border-[#fecaca] bg-[#fef2f2] px-1.5 py-[2px] font-mono-data text-[10.5px] font-medium text-[#991b1b] tabular-nums hover:bg-[#fee2e2]"
                                aria-expanded={showErrors}
                              >
                                {job.failed_files} failed
                                {errors.length > 0 &&
                                  (showErrors ? (
                                    <ChevronUpIcon className="h-3 w-3" />
                                  ) : (
                                    <ChevronDownIcon className="h-3 w-3" />
                                  ))}
                              </button>
                            )}
                          </div>
                        </div>

                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#e4e4e7]">
                          <div
                            className={`h-full rounded-full transition-all duration-300 ${
                              job.status === "failed"
                                ? "bg-[#dc2626]"
                                : job.status === "completed"
                                  ? "bg-[#166534]"
                                  : "bg-[#1d4ed8]"
                            }`}
                            style={{ width: `${job.total_files === 0 && active ? 15 : pct}%` }}
                          />
                        </div>

                        {showErrors && errors.length > 0 && (() => {
                          const classified = errors.map(classifyIngestErrorClient);
                          const breakdown = buildErrorBreakdown(job, classified);
                          const activeReason = jobErrorFilter[job.job_id] ?? null;
                          const activeBreakdown = activeReason
                            ? breakdown.find((b) => b.reason === activeReason) ?? null
                            : null;
                          const visibleErrors = activeReason
                            ? classified.filter((entry) => entry.reason === activeReason)
                            : classified;
                          return (
                            <div className="space-y-2 rounded-md border border-[#fecaca]/90 bg-white p-2.5">
                              {/* Grouped reason summary pills */}
                              <div className="flex flex-wrap items-center gap-1.5">
                                <button
                                  type="button"
                                  onClick={() =>
                                    setJobErrorFilter((prev) => ({
                                      ...prev,
                                      [job.job_id]: null,
                                    }))
                                  }
                                  className={`btn-press inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-mono-data text-[10.5px] font-medium tabular-nums transition-colors ${
                                    activeReason === null
                                      ? "border-[#09090b] bg-[#09090b] text-white"
                                      : "border-[#e4e4e7] bg-[#fafafa] text-[#27272a] hover:bg-[#f4f4f5]"
                                  }`}
                                >
                                  All ({classified.length})
                                </button>
                                {breakdown.map((item) => {
                                  const isSelected = activeReason === item.reason;
                                  return (
                                    <button
                                      key={item.reason}
                                      type="button"
                                      onClick={() =>
                                        setJobErrorFilter((prev) => ({
                                          ...prev,
                                          [job.job_id]: isSelected ? null : item.reason,
                                        }))
                                      }
                                      className={`btn-press inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10.5px] font-medium transition-colors ${
                                        isSelected
                                          ? "border-[#09090b] bg-[#09090b] text-white"
                                          : "border-[#e4e4e7] bg-[#fafafa] text-[#27272a] hover:border-[#d4d4d8] hover:bg-[#f4f4f5]"
                                      }`}
                                    >
                                      <span>{item.label}</span>
                                      <span
                                        className={`font-mono-data tabular-nums ${
                                          isSelected ? "text-[#d4d4d8]" : "text-[#71717a]"
                                        }`}
                                      >
                                        ({item.count})
                                      </span>
                                    </button>
                                  );
                                })}
                              </div>

                              {/* Remediation hint banner when filtered to a specific reason */}
                              {activeBreakdown?.hint && (
                                <div className="rounded border border-[#e4e4e7] bg-[#fafafa] px-2.5 py-1.5 text-[11px] text-[#27272a]">
                                  <span className="font-semibold text-[#09090b]">
                                    Remediation:
                                  </span>{" "}
                                  {activeBreakdown.hint}
                                </div>
                              )}

                              {/* Scrollable wrapped error list */}
                              <div className="max-h-80 divide-y divide-[#e4e4e7] overflow-y-auto rounded border border-[#e4e4e7] bg-[#fafafa]">
                                {visibleErrors.map((entry, idx) => (
                                  <div
                                    key={`${entry.file}-${idx}`}
                                    className="space-y-1 px-2.5 py-2 text-[11px]"
                                  >
                                    <div className="flex flex-wrap items-start justify-between gap-2">
                                      <span className="font-mono-data min-w-0 flex-1 break-all font-medium text-[#09090b]">
                                        {entry.file}
                                      </span>
                                      <Badge
                                        tone={reasonBadgeTone(entry.reason)}
                                        size="sm"
                                        className="shrink-0"
                                      >
                                        {entry.label}
                                      </Badge>
                                    </div>
                                    <p className="whitespace-pre-wrap break-words text-[#991b1b]">
                                      {entry.error}
                                    </p>
                                    {activeReason === null && entry.hint && (
                                      <p className="whitespace-pre-wrap break-words text-[10.5px] text-[#71717a]">
                                        Hint: {entry.hint}
                                      </p>
                                    )}
                                  </div>
                                ))}
                              </div>
                            </div>
                          );
                        })()}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        )}
      </section>

      {/* Slim Single-File Upload Dropzone */}
      <div
        onDragOver={(e) => {
          e.preventDefault();
          if (!isReviewer) setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e: DragEvent<HTMLDivElement>) => {
          e.preventDefault();
          setDragging(false);
          if (e.dataTransfer?.files?.length) void ingestFiles(e.dataTransfer.files);
        }}
        className={`relative flex flex-wrap items-center justify-between gap-3 overflow-hidden rounded-lg border border-dashed px-3.5 py-2.5 transition-colors ${
          dragging
            ? "border-[#1d4ed8] bg-[#eff6ff]"
            : "border-[#d4d4d8] bg-white hover:border-[#a1a1aa]"
        }`}
      >
        <input
          ref={fileRef}
          type="file"
          multiple
          accept=".pdf,.xlsx,.xlsm,.docx,.md,.txt,.csv,.log,.json"
          aria-label="Upload knowledge documents"
          className="hidden"
          onChange={(e) => {
            if (e.target.files?.length) {
              void ingestFiles(e.target.files);
              e.target.value = "";
            }
          }}
        />
        <div className="flex flex-wrap items-center gap-2.5 text-[12.5px] text-[#27272a]">
          <div className="flex h-6 w-6 items-center justify-center rounded border border-[#e4e4e7] bg-[#fafafa]">
            {indexing ? (
              <RefreshIcon className="h-3.5 w-3.5 animate-spin text-[#1d4ed8]" />
            ) : (
              <UploadIcon className="h-3.5 w-3.5 text-[#52525b]" />
            )}
          </div>
          <span className="font-medium text-[#09090b]">
            {indexing ? "Chunking & embedding locally..." : "Drop or select files"}
          </span>
          <Badge tone="neutral" size="sm" className="capitalize">
            {ingestDept}
          </Badge>
          <Badge
            tone={classificationTone(ingestClass)}
            size="sm"
            dot
            className="capitalize"
          >
            {ingestClass}
          </Badge>
          <div className="hidden items-center gap-1 md:flex">
            {["PDF", "XLSX", "DOCX", "MD", "TXT", "CSV", "LOG", "JSON"].map((ext) => (
              <span
                key={ext}
                className="font-mono-data rounded border border-[#e4e4e7] bg-[#f4f4f5] px-1.5 py-0.25 text-[10px] text-[#71717a]"
              >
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
          className="surface-elevated flex flex-wrap items-center gap-2 px-3.5 py-2 focus-within:border-[#09090b] focus-within:ring-2 focus-within:ring-[#09090b]/5 sm:flex-nowrap"
        >
          <SearchIcon className="h-4 w-4 shrink-0 text-[#71717a]" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            disabled={!hasKbDocs}
            placeholder={
              hasKbDocs
                ? "Hybrid vector + BM25 search across local docs..."
                : "Index a document to enable search..."
            }
            className="min-w-0 flex-1 bg-transparent text-[13px] text-[#09090b] placeholder-[#71717a] outline-none disabled:cursor-not-allowed"
          />
          <select
            value={searchDept}
            onChange={(e) => setSearchDept(e.target.value)}
            aria-label="Filter search by department"
            className="h-7 shrink-0 rounded-md border border-[#e4e4e7] bg-[#fafafa] px-2 text-[11.5px] text-[#27272a] capitalize outline-none transition-colors focus:border-[#09090b]"
          >
            <option value="">All depts</option>
            {DEPARTMENTS.map((dept) => (
              <option key={dept} value={dept}>
                {dept}
              </option>
            ))}
          </select>
          {!query && hasKbDocs && (
            <span className="kbd-key hidden shrink-0 md:inline-flex">Enter</span>
          )}
          {query && (
            <button
              type="button"
              onClick={() => {
                setQuery("");
                setResults(null);
                setActiveQuery("");
              }}
              aria-label="Clear search"
              className="btn-press btn-ghost p-1 text-[#71717a] hover:text-[#09090b]"
            >
              <CloseIcon className="h-3.5 w-3.5" />
            </button>
          )}
          <button
            type="submit"
            disabled={searching || !query.trim() || !hasKbDocs}
            className="btn-press btn-primary shrink-0 px-3 py-1 text-[12px] font-medium"
          >
            {searching ? "Searching..." : "Search"}
          </button>
        </form>

        {results && (
          <div className="surface-card divide-y divide-[#e4e4e7] overflow-hidden">
            <div className="flex items-center justify-between bg-[#fafafa] px-3.5 py-1.5">
              <span className="font-mono-data text-[11px] text-[#52525b]">
                {results.length} {results.length === 1 ? "match" : "matches"}
                {searchDept ? ` in ${searchDept}` : ""} ·{" "}
                <span className="text-[#09090b]">
                  &ldquo;{activeQuery || query}&rdquo;
                </span>
                <span className="ml-2 hidden text-[#71717a] sm:inline">
                  Click any hit to inspect provenance
                </span>
              </span>
              <button
                type="button"
                onClick={() => {
                  setResults(null);
                  setActiveQuery("");
                }}
                className="btn-press btn-ghost px-1.5 py-0.5 text-[11px]"
              >
                Clear
              </button>
            </div>
            {results.length === 0 ? (
              <div className="px-4 py-7 text-center text-[12.5px] text-[#71717a]">
                No matching chunks found.
              </div>
            ) : (
              results.map((chunk, idx) => {
                const score = typeof chunk.score === "number" ? chunk.score : null;
                const pct =
                  score !== null ? Math.max(8, Math.min(100, (score / maxScore) * 100)) : 0;
                const body = chunk.content || chunk.text || "";
                const dept =
                  typeof chunk.department === "string" ? chunk.department : undefined;
                const cls =
                  typeof chunk.classification === "string"
                    ? chunk.classification
                    : undefined;
                return (
                  <div
                    key={`${chunk.chunk_id}-${idx}`}
                    role="button"
                    tabIndex={0}
                    onClick={() => openCitation(chunk)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        openCitation(chunk);
                      }
                    }}
                    className="cursor-pointer space-y-1.5 px-3.5 py-3 text-left transition-colors hover:bg-[#fafafa] focus:bg-[#f4f4f5] focus:outline-none"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge tone="blue">{chunk.document_id}</Badge>
                        {typeof chunk.page_no === "number" && (
                          <Badge tone="neutral">p. {chunk.page_no}</Badge>
                        )}
                        {dept && (
                          <Badge tone="neutral" className="capitalize">
                            {dept}
                          </Badge>
                        )}
                        {cls && (
                          <Badge
                            tone={classificationTone(cls)}
                            dot
                            className="capitalize"
                          >
                            {cls}
                          </Badge>
                        )}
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
                            <span className="font-mono-data w-11 text-right text-[11px] font-semibold text-[#166534] tabular-nums">
                              {score.toFixed(3)}
                            </span>
                          </div>
                        )}
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onAskWorkbench(
                              `Using "${chunk.document_id}"${typeof chunk.page_no === "number" ? ` (p. ${chunk.page_no})` : ""}:\n\n> ${body}\n\n${(activeQuery || query).trim() || "Summarize key findings."}`,
                            );
                          }}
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

      {/* Enterprise Documents Table with filters & server-side pagination */}
      <div className="surface-card overflow-hidden">
        {/* Compact filter bar */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#e4e4e7] bg-[#fafafa] px-3.5 py-2">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative flex items-center">
              <SearchIcon className="pointer-events-none absolute left-2 h-3.5 w-3.5 text-[#71717a]" />
              <input
                value={filterSearch}
                onChange={(e) => setFilterSearch(e.target.value)}
                placeholder="Filter filename..."
                aria-label="Filter documents by filename"
                className="h-7 w-44 rounded-md border border-[#d4d4d8] bg-white pr-2 pl-7 text-[12px] text-[#09090b] placeholder-[#a1a1aa] outline-none transition-colors focus:border-[#09090b] sm:w-56"
              />
            </div>
            <select
              value={filterDepartment}
              onChange={(e) => {
                setFilterDepartment(e.target.value);
                setOffset(0);
              }}
              aria-label="Filter documents by department"
              className="h-7 rounded-md border border-[#d4d4d8] bg-white px-2 text-[12px] text-[#27272a] capitalize outline-none transition-colors focus:border-[#09090b]"
            >
              <option value="">All departments</option>
              {DEPARTMENTS.map((dept) => (
                <option key={dept} value={dept}>
                  {dept}
                </option>
              ))}
            </select>
            <select
              value={filterClassification}
              onChange={(e) => {
                setFilterClassification(e.target.value);
                setOffset(0);
              }}
              aria-label="Filter documents by classification"
              className="h-7 rounded-md border border-[#d4d4d8] bg-white px-2 text-[12px] text-[#27272a] capitalize outline-none transition-colors focus:border-[#09090b]"
            >
              <option value="">All classes</option>
              {CLASSIFICATIONS.map((cls) => (
                <option key={cls} value={cls}>
                  {cls}
                </option>
              ))}
            </select>
            {hasFilters && (
              <button
                type="button"
                onClick={() => {
                  setFilterSearch("");
                  setDebouncedSearch("");
                  setFilterDepartment("");
                  setFilterClassification("");
                  setOffset(0);
                }}
                className="btn-press btn-ghost px-2 py-0.5 text-[11px] font-medium text-[#52525b]"
              >
                Reset filters
              </button>
            )}
          </div>
          {loadingDocs && (
            <span className="font-mono-data text-[10.5px] text-[#71717a]">
              Loading...
            </span>
          )}
        </div>

        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-[12.5px]">
            <thead>
              <tr className="border-b border-[#e4e4e7] bg-[#fafafa] text-[10.5px] font-semibold uppercase tracking-wide text-[#71717a]">
                <th className="px-3.5 py-2">Document</th>
                <th className="px-3.5 py-2">Type</th>
                <th className="px-3.5 py-2">Dept</th>
                <th className="px-3.5 py-2">Class</th>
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
                  <td
                    colSpan={9}
                    className="px-4 py-10 text-center text-[12.5px] text-[#71717a]"
                  >
                    {loadingDocs
                      ? "Loading documents..."
                      : hasFilters
                        ? "No documents match the current filters."
                        : "No documents indexed yet."}
                  </td>
                </tr>
              ) : (
                docs.map((doc) => {
                  const ext = getExt(doc.filename);
                  const deptLabel = doc.department || "general";
                  const classLabel = doc.classification || "internal";
                  return (
                    <tr
                      key={doc.document_id}
                      className="transition-colors hover:bg-[#f4f4f5]/75"
                    >
                      <td
                        className="max-w-[260px] truncate px-3.5 py-2.5 font-medium text-[#09090b]"
                        title={doc.filename}
                      >
                        {doc.filename}
                      </td>
                      <td className="whitespace-nowrap px-3.5 py-2.5">
                        <span
                          className={`font-mono-data inline-flex rounded border px-1.5 py-0.5 text-[10px] font-semibold ${extTone(ext)}`}
                        >
                          {ext}
                        </span>
                      </td>
                      <td className="whitespace-nowrap px-3.5 py-2.5">
                        <Badge tone="neutral" size="sm" className="capitalize">
                          {deptLabel}
                        </Badge>
                      </td>
                      <td className="whitespace-nowrap px-3.5 py-2.5">
                        <Badge
                          tone={classificationTone(classLabel)}
                          size="sm"
                          dot
                          className="capitalize"
                        >
                          {classLabel}
                        </Badge>
                      </td>
                      <td className="font-mono-data whitespace-nowrap px-3.5 py-2.5 text-right text-[11.5px] text-[#52525b] tabular-nums">
                        {formatBytes(doc.size_bytes)}
                      </td>
                      <td className="font-mono-data whitespace-nowrap px-3.5 py-2.5 text-right text-[11.5px] font-medium text-[#09090b] tabular-nums">
                        {doc.chunk_count}
                      </td>
                      <td className="whitespace-nowrap px-3.5 py-2.5">
                        {doc.embedded ? (
                          <span
                            title={
                              doc.embedding_model
                                ? `${doc.embedding_model}${
                                    typeof doc.embedding_dim === "number" && doc.embedding_dim > 0
                                      ? ` (${doc.embedding_dim}d)`
                                      : ""
                                  }`
                                : typeof doc.embedding_dim === "number" && doc.embedding_dim > 0
                                  ? `${doc.embedding_dim}d vector`
                                  : "Vector embedded"
                            }
                          >
                            <Badge tone="green" dot>
                              {typeof doc.embedding_dim === "number" && doc.embedding_dim > 0
                                ? `${doc.embedding_dim}d`
                                : "Embedded"}
                            </Badge>
                          </span>
                        ) : (
                          <Badge tone="yellow" dot>
                            BM25 only
                          </Badge>
                        )}
                      </td>
                      <td className="whitespace-nowrap px-3.5 py-2.5">
                        <button
                          type="button"
                          onClick={() => void copySha(doc.sha256, doc.document_id)}
                          title={doc.sha256}
                          className="btn-press font-mono-data inline-flex items-center gap-1 rounded border border-[#e4e4e7] bg-[#fafafa] px-1.5 py-0.5 text-[11px] text-[#52525b] hover:border-[#d4d4d8] hover:text-[#09090b]"
                        >
                          {copiedId === doc.document_id ? (
                            <>
                              <CheckIcon className="h-3 w-3 text-[#166534]" />
                              <span className="text-[#166534]">Copied</span>
                            </>
                          ) : (
                            <>
                              {doc.sha256.slice(0, 10)}…
                              <CopyIcon className="h-3 w-3" />
                            </>
                          )}
                        </button>
                      </td>
                      <td className="whitespace-nowrap px-3.5 py-2.5 text-right">
                        {isReviewer ? (
                          <span className="font-mono-data text-[10.5px] text-[#a1a1aa]">
                            Read-only
                          </span>
                        ) : confirmDeleteId === doc.document_id ? (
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

        {/* Server-side pagination footer */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#e4e4e7] bg-[#fafafa] px-3.5 py-2 text-[11.5px] text-[#52525b]">
          <span className="font-mono-data tabular-nums">
            {totalDocs === 0
              ? "Showing 0 of 0"
              : `Showing ${pageStart}–${pageEnd} of ${totalDocs}`}
          </span>
          <div className="inline-flex items-center gap-1.5">
            <button
              type="button"
              disabled={!canPrev || loadingDocs}
              onClick={() => setOffset((prev) => Math.max(0, prev - PAGE_SIZE))}
              className="btn-press btn-secondary px-2.5 py-1 text-[11.5px] font-medium disabled:opacity-45"
            >
              Prev
            </button>
            <button
              type="button"
              disabled={!canNext || loadingDocs}
              onClick={() => setOffset((prev) => prev + PAGE_SIZE)}
              className="btn-press btn-secondary px-2.5 py-1 text-[11.5px] font-medium disabled:opacity-45"
            >
              Next
            </button>
          </div>
        </div>
      </div>

      <CitationDrawer
        open={citationOpen}
        citation={activeCitation}
        onClose={() => setCitationOpen(false)}
        query={activeQuery || query}
      />
    </div>
  );
}
