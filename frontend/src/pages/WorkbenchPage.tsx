import {
  useEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import { Badge, type BadgeTone } from "../components/Badge";
import {
  ArrowUpIcon,
  CheckIcon,
  CloseIcon,
  ImageIcon,
  RefreshIcon,
} from "../components/Icons";
import { MarkdownRenderer } from "../components/MarkdownRenderer";
import {
  approveTask,
  createTask,
  getTaskEvents,
  runWorker,
} from "../services/api";
import type {
  Session,
  TaskEvent,
  TaskMode,
  TaskResponse,
  WorkerPayload,
  WorkerResponse,
} from "../types/api";

interface WorkbenchPageProps {
  session: Session;
  onRefreshNetwork: () => void;
}

const MODES: Array<{ value: TaskMode; label: string }> = [
  { value: "request_review", label: "Review Gate" },
  { value: "plan", label: "Plan Only" },
  { value: "sandbox_auto", label: "Sandbox Auto" },
];

const WORKER_PRESETS: Array<{
  id: WorkerPayload["worker"];
  title: string;
  subtitle: string;
  action: string;
  params: Record<string, unknown>;
}> = [
  {
    id: "ocr",
    title: "Document OCR",
    subtitle: "glm-ocr:q8_0 · Tables & P&IDs",
    action: "validate_upload",
    params: { filename: "inspection.pdf", size_bytes: 2048 },
  },
  {
    id: "rag",
    title: "Local RAG",
    subtitle: "nomic-embed-text · 768-dim",
    action: "hybrid_search",
    params: { query: "valve pressure spec", top_k: 5 },
  },
  {
    id: "sandbox",
    title: "Code Sandbox",
    subtitle: "Isolated · --network none",
    action: "scan_ast",
    params: { code: "x = 42 * 2\nprint(x)" },
  },
  {
    id: "deliverables",
    title: "Deliverables",
    subtitle: "Sealed .docx / .xlsx export",
    action: "check_qa",
    params: { values: [120, 240, 360] },
  },
];

interface RunStep {
  id: string;
  label: string;
  detail: string;
  afterSec: number;
}

function getRunSteps(promptText: string, hasAttachment: boolean): RunStep[] {
  const lower = promptText.toLowerCase();
  const isCoding =
    /\b(website|html|css|code|script|app|build|create|component|api|function|react|python|rust)\b/.test(
      lower,
    );
  return [
    {
      id: "route",
      label: "Routing task",
      detail: "Selecting local model & verifying zero-egress policy",
      afterSec: 0,
    },
    {
      id: "load",
      label: hasAttachment ? "Preparing model & vision" : "Loading local model",
      detail: "Connecting to Ollama on 127.0.0.1:11434",
      afterSec: 0.8,
    },
    {
      id: "think",
      label: "Thinking",
      detail: "Analyzing prompt context and planning response",
      afterSec: 2.5,
    },
    {
      id: "generate",
      label: isCoding ? "Coding & writing output" : "Generating response",
      detail: isCoding
        ? "Writing code and saving any HTML artifacts to artifacts/"
        : "Producing local model reply",
      afterSec: 6.0,
    },
  ];
}
function eventTone(eventType: string): BadgeTone {
  if (eventType === "egress_snapshot" || eventType === "assistant_response") return "green";
  if (eventType === "file_written") return "green";
  if (eventType === "model_selected") return "blue";
  if (eventType.includes("error") || eventType.includes("denied")) return "red";
  if (eventType.includes("pending") || eventType.includes("approval")) return "yellow";
  return "neutral";
}

function formatTime(raw: string | number | undefined): string {
  if (!raw) return new Date().toLocaleTimeString();
  const dt = new Date(raw);
  return Number.isNaN(dt.getTime()) ? String(raw) : dt.toLocaleTimeString();
}

interface AttachedImage {
  id: string;
  name: string;
  sizeBytes: number;
  dataUrl: string;
  base64: string;
  isHeic: boolean;
}

function isSupportedImageFile(file: File): boolean {
  if (file.type.startsWith("image/")) return true;
  return /\.(png|jpe?g|webp|gif|bmp|heic|heif)$/i.test(file.name);
}

function isHeicFile(file: File): boolean {
  return (
    file.type === "image/heic" ||
    file.type === "image/heif" ||
    /\.(heic|heif)$/i.test(file.name)
  );
}

function fileToAttachedImage(file: File): Promise<AttachedImage> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(`Could not read ${file.name}`));
    reader.onload = () => {
      const dataUrl = String(reader.result || "");
      const comma = dataUrl.indexOf(",");
      const base64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
      resolve({
        id: `${file.name}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        name: file.name || "pasted-image.png",
        sizeBytes: file.size,
        dataUrl,
        base64,
        isHeic: isHeicFile(file),
      });
    };
    reader.readAsDataURL(file);
  });
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function WorkbenchPage({ session, onRefreshNetwork }: WorkbenchPageProps) {
  const isReviewer = session.role === "reviewer";
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [prompt, setPrompt] = useState("");
  const [mode, setMode] = useState<TaskMode>("request_review");
  const [hasAttachment, setHasAttachment] = useState(false);
  const [images, setImages] = useState<AttachedImage[]>([]);
  const [isDragging, setIsDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [lastDurationSec, setLastDurationSec] = useState<number | null>(null);
  const [activePromptSnapshot, setActivePromptSnapshot] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    if (!busy) return;
    const startedAt = Date.now();
    setElapsedSec(0);
    const id = window.setInterval(() => {
      setElapsedSec((Date.now() - startedAt) / 1000);
    }, 200);
    return () => window.clearInterval(id);
  }, [busy]);

  const runSteps = getRunSteps(
    activePromptSnapshot || prompt,
    hasAttachment || images.length > 0,
  );
  const activeStepIndex = busy
    ? runSteps.reduce(
        (acc, step, idx) => (elapsedSec >= step.afterSec ? idx : acc),
        0,
      )
    : -1;
  const activeStep = activeStepIndex >= 0 ? runSteps[activeStepIndex] : null;

  const [activeTask, setActiveTask] = useState<TaskResponse | null>(null);
  const [events, setEvents] = useState<TaskEvent[]>([]);
  const [responseView, setResponseView] = useState<"preview" | "raw">("preview");
  const [copiedReply, setCopiedReply] = useState(false);
  const [workerBusy, setWorkerBusy] = useState<string | null>(null);
  const [workerResult, setWorkerResult] = useState<WorkerResponse | null>(null);

  async function addImageFiles(files: FileList | File[]) {
    const list = Array.from(files).filter(isSupportedImageFile);
    if (list.length === 0) return;
    setError("");
    const oversized = list.find((f) => f.size > 8 * 1024 * 1024);
    if (oversized) {
      setError(`Image "${oversized.name}" exceeds the 8 MB local limit.`);
      return;
    }
    try {
      const converted = await Promise.all(list.map(fileToAttachedImage));
      setImages((prev) => [...prev, ...converted].slice(0, 4));
      setHasAttachment(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to attach image.");
    }
  }

  function handlePaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    if (isReviewer || busy) return;
    const items = Array.from(e.clipboardData?.items || []);
    const imgFiles = items
      .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
      .map((item) => item.getAsFile())
      .filter((f): f is File => f !== null);
    if (imgFiles.length > 0) {
      e.preventDefault();
      void addImageFiles(imgFiles);
    }
  }

  function handleDragOver(e: DragEvent<HTMLFormElement>) {
    if (isReviewer || busy) return;
    e.preventDefault();
    if (!isDragging) setIsDragging(true);
  }

  function handleDragLeave(e: DragEvent<HTMLFormElement>) {
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    setIsDragging(false);
  }

  function handleDrop(e: DragEvent<HTMLFormElement>) {
    if (isReviewer || busy) return;
    e.preventDefault();
    setIsDragging(false);
    if (e.dataTransfer?.files?.length) {
      void addImageFiles(e.dataTransfer.files);
    }
  }

  function removeImage(id: string) {
    setImages((prev) => {
      const next = prev.filter((img) => img.id !== id);
      if (next.length === 0) setHasAttachment(false);
      return next;
    });
  }

  async function submitTask() {
    const cleanPrompt =
      prompt.trim() ||
      (images.length > 0 ? "Analyze the attached image carefully." : "");
    if (!cleanPrompt || isReviewer || busy) return;

    setError("");
    setActivePromptSnapshot(cleanPrompt);
    setLastDurationSec(null);
    setBusy(true);
    const t0 = performance.now();
    try {
      const task = await createTask(session.token, {
        prompt: cleanPrompt,
        has_image_or_pdf: hasAttachment || images.length > 0,
        mode,
        images: images.map((img) => img.base64),
      });
      setActiveTask(task);
      setPrompt("");
      setImages([]);
      setHasAttachment(false);
      const evts = await getTaskEvents(session.token, task.task_id);
      setEvents(evts);
      setLastDurationSec((performance.now() - t0) / 1000);
      onRefreshNetwork();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create task.");
    } finally {
      setBusy(false);
    }
  }

  function handleFormSubmit(e: FormEvent) {
    e.preventDefault();
    void submitTask();
  }

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      void submitTask();
    }
  }

  async function handleApproval(approved: boolean) {
    if (!activeTask || busy) return;
    setError("");
    setBusy(true);
    try {
      const updated = await approveTask(session.token, activeTask.task_id, approved);
      setActiveTask((prev) => ({ ...(prev ?? {}), ...updated }));
      const evts = await getTaskEvents(session.token, activeTask.task_id);
      setEvents(evts);
      onRefreshNetwork();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Approval action failed.");
    } finally {
      setBusy(false);
    }
  }

  async function handleRefreshEvents() {
    if (!activeTask) return;
    try {
      const evts = await getTaskEvents(session.token, activeTask.task_id);
      setEvents(evts);
      onRefreshNetwork();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to refresh events.");
    }
  }

  async function handleRunWorker(preset: (typeof WORKER_PRESETS)[number]) {
    if (isReviewer || workerBusy) return;
    setError("");
    setWorkerBusy(preset.id);
    try {
      const res = await runWorker(session.token, {
        worker: preset.id,
        action: preset.action,
        params: preset.params,
      });
      setWorkerResult(res);
      onRefreshNetwork();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Worker call failed.");
    } finally {
      setWorkerBusy(null);
    }
  }

  const awaitingApproval =
    Boolean(activeTask?.pending_approval) ||
    activeTask?.state === "pending_approval" ||
    activeTask?.status === "pending_approval";

  return (
    <div className="space-y-10">
      {/* Editorial Header */}
      <header className="animate-enter space-y-2">
        <h1 className="font-editorial text-[34px] text-[#111111]">
          What would you like to run?
        </h1>
        <p className="text-[14px] text-[#787774]">
          Tasks route locally through your configured Ollama models with zero
          external egress.
        </p>
      </header>

      {isReviewer && (
        <div className="animate-enter stagger-1 rounded-lg border border-[#efe2ba] bg-[#fbf3db] px-4 py-3 text-[13px] text-[#956400]">
          Signed in as <strong className="font-medium">Reviewer</strong> —
          read-only access is active. You can inspect audit logs and model status.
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

      {/* Minimalist Task Composer — supports Paste & Drag-and-Drop images */}
      <form
        onSubmit={handleFormSubmit}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        className={`surface-card animate-enter stagger-1 relative overflow-hidden ${
          isDragging ? "border-dashed border-[#1f6c9f] bg-[#e1f3fe]/20" : ""
        }`}
      >
        {isDragging && (
          <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center bg-[#fbfbfa]/90 text-[14px] font-medium text-[#1f6c9f]">
            Drop image to attach for vision model
          </div>
        )}

        <input
          ref={fileInputRef}
          type="file"
          accept="image/*,.heic,.heif"
          multiple
          aria-label="Upload image"
          className="hidden"
          onChange={(e) => {
            if (e.target.files?.length) {
              void addImageFiles(e.target.files);
              e.target.value = "";
            }
          }}
        />

        {images.length > 0 && (
          <div className="flex flex-wrap gap-2.5 border-b border-[#eaeaea] bg-[#fbfbfa] px-5 py-3">
            {images.map((img) => (
              <div
                key={img.id}
                className="flex items-center gap-2.5 rounded-lg border border-[#eaeaea] bg-white p-1.5 pr-2.5"
              >
                {img.isHeic ? (
                  <div className="flex h-10 w-10 items-center justify-center rounded border border-[#eaeaea] bg-[#f4f3ef] font-mono-data text-[10px] font-semibold text-[#55544f]">
                    HEIC
                  </div>
                ) : (
                  <img
                    src={img.dataUrl}
                    alt={img.name}
                    className="h-10 w-10 rounded object-cover"
                  />
                )}
                <div className="min-w-0">
                  <div className="max-w-[140px] truncate text-[12px] font-medium text-[#111111]">
                    {img.name}
                  </div>
                  <div className="font-mono-data text-[10px] text-[#9b9a97]">
                    {formatBytes(img.sizeBytes)}
                    {img.isHeic ? " · auto-PNG" : ""}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => removeImage(img.id)}
                  aria-label={`Remove ${img.name}`}
                  className="btn-press ml-1 rounded p-1 text-[#787774] hover:bg-[#fdebeb] hover:text-[#9f2f2d]"
                >
                  <CloseIcon className="h-3 w-3" />
                </button>
              </div>
            ))}
          </div>
        )}

        <textarea
          rows={4}
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          onPaste={handlePaste}
          onKeyDown={handleKeyDown}
          disabled={isReviewer || busy}
          placeholder={
            isReviewer
              ? "Read-only reviewer session"
              : "Describe a task, or paste / drag & drop an image for vision..."
          }
          className="w-full resize-none bg-transparent px-5 pt-5 pb-3 text-[15px] leading-relaxed text-[#111111] placeholder-[#9b9a97] outline-none disabled:cursor-not-allowed disabled:opacity-60"
        />

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[#eaeaea] bg-[#fbfbfa] px-4 py-3">
          <div className="flex flex-wrap items-center gap-1.5">
            {MODES.map((m) => (
              <button
                key={m.value}
                type="button"
                disabled={isReviewer}
                onClick={() => setMode(m.value)}
                className={`btn-press rounded-md px-2.5 py-1 text-[12px] ${
                  mode === m.value
                    ? "bg-[#111111] font-medium text-white"
                    : "text-[#55544f] hover:bg-[#efeee9] hover:text-[#111111]"
                }`}
              >
                {m.label}
              </button>
            ))}

            <button
              type="button"
              disabled={isReviewer || busy}
              onClick={() => fileInputRef.current?.click()}
              className={`btn-press ml-1 inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-[12px] ${
                images.length > 0 || hasAttachment
                  ? "border-[#cbe6f9] bg-[#e1f3fe] text-[#1f6c9f]"
                  : "border-[#eaeaea] bg-white text-[#787774] hover:text-[#111111]"
              }`}
            >
              <ImageIcon className="h-3.5 w-3.5" />
              <span>
                {images.length > 0
                  ? `${images.length} image${images.length > 1 ? "s" : ""}`
                  : "Attach image"}
              </span>
            </button>
          </div>

          <div className="flex items-center gap-2.5">
            <span className="hidden items-center gap-1 text-[11px] text-[#9b9a97] sm:inline-flex">
              <kbd className="kbd-key">⌘</kbd>
              <kbd className="kbd-key">↵</kbd>
            </span>
            <button
              type="submit"
              disabled={isReviewer || busy || (!prompt.trim() && images.length === 0)}
              aria-label="Run task"
              className="btn-press btn-primary inline-flex h-8 items-center gap-1.5 px-3 text-[12px] font-medium"
            >
              <span>{busy ? "Running" : "Run"}</span>
              <ArrowUpIcon className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      </form>

      {/* Live Model Working Indicator */}
      {busy && activeStep && (
        <section
          aria-live="polite"
          className="surface-card animate-enter space-y-4 p-5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2.5">
              <span className="animate-soft-pulse h-2 w-2 rounded-full bg-[#1f6c9f]" />
              <span className="text-[13px] font-medium text-[#111111]">
                Model is working — {activeStep.label}...
              </span>
              <Badge tone="blue">In progress</Badge>
            </div>
            <span className="font-mono-data text-[12px] text-[#787774]">
              {elapsedSec.toFixed(1)}s elapsed
            </span>
          </div>

          <div className="h-1 w-full overflow-hidden rounded-full bg-[#f4f3ef]">
            <div
              className="h-full origin-left bg-[#111111] transition-transform duration-300"
              style={{
                transform: `scaleX(${Math.min(
                  0.96,
                  (activeStepIndex + 1) / runSteps.length,
                )})`,
                transitionTimingFunction: "cubic-bezier(0.23, 1, 0.32, 1)",
              }}
            />
          </div>

          <ol className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
            {runSteps.map((step, idx) => {
              const done = idx < activeStepIndex;
              const current = idx === activeStepIndex;
              return (
                <li
                  key={step.id}
                  className={`rounded-md border px-3 py-2.5 ${
                    current
                      ? "border-[#cbe6f9] bg-[#e1f3fe]/45"
                      : done
                        ? "border-[#dce7da] bg-[#edf3ec]/50"
                        : "border-[#eaeaea] bg-[#fbfbfa]"
                  }`}
                >
                  <div className="flex items-center justify-between gap-1.5">
                    <span
                      className={`text-[12px] font-medium ${
                        current || done ? "text-[#111111]" : "text-[#9b9a97]"
                      }`}
                    >
                      {step.label}
                    </span>
                    {done && (
                      <CheckIcon className="h-3.5 w-3.5 shrink-0 text-[#346538]" />
                    )}
                    {current && (
                      <span className="animate-soft-pulse h-1.5 w-1.5 shrink-0 rounded-full bg-[#1f6c9f]" />
                    )}
                  </div>
                  <p className="mt-0.5 text-[11px] leading-snug text-[#787774]">
                    {step.detail}
                  </p>
                </li>
              );
            })}
          </ol>
        </section>
      )}

      {/* Active Task & Approval Gate */}
      {activeTask && !busy && (
        <section className="animate-enter space-y-4">
          <div className="surface-card flex flex-wrap items-center justify-between gap-4 p-5">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono-data text-[12px] font-medium text-[#111111]">
                  {activeTask.task_id}
                </span>
                <Badge tone={awaitingApproval ? "yellow" : "blue"}>
                  {String(activeTask.state || activeTask.status || "active")}
                </Badge>
                {activeTask.model_id && (
                  <Badge tone="neutral">{String(activeTask.model_id)}</Badge>
                )}
                {lastDurationSec !== null && (
                  <Badge tone="green">Done in {lastDurationSec.toFixed(1)}s</Badge>
                )}
              </div>
              <p className="text-[12px] text-[#787774]">
                Role routed: <span className="font-mono-data text-[#2f3437]">{String(activeTask.role || "auto")}</span>
              </p>
            </div>

            <div className="flex items-center gap-2">
              {awaitingApproval && !isReviewer && (
                <>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleApproval(false)}
                    className="btn-press inline-flex items-center gap-1.5 rounded-md border border-[#f4d4d4] bg-[#fdebeb] px-3 py-1.5 text-[12px] font-medium text-[#9f2f2d]"
                  >
                    <CloseIcon className="h-3.5 w-3.5" />
                    Reject
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleApproval(true)}
                    className="btn-press inline-flex items-center gap-1.5 rounded-md border border-[#dce7da] bg-[#edf3ec] px-3 py-1.5 text-[12px] font-medium text-[#346538]"
                  >
                    <CheckIcon className="h-3.5 w-3.5" />
                    Approve
                  </button>
                </>
              )}
              <button
                type="button"
                onClick={() => void handleRefreshEvents()}
                className="btn-press btn-secondary inline-flex items-center gap-1.5 px-2.5 py-1.5 text-[12px]"
              >
                <RefreshIcon className="h-3.5 w-3.5" />
                Refresh
              </button>
            </div>
          </div>

          {/* Live Assistant Response Card */}
          {typeof activeTask.response === "string" && activeTask.response.trim() && (
            <div className="surface-card overflow-hidden">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#eaeaea] bg-[#fbfbfa] px-5 py-3">
                <div className="flex items-center gap-2">
                  <Badge tone="green">
                    Response · {String(activeTask.model_id || "local")}
                  </Badge>
                  <span className="hidden text-[11px] text-[#9b9a97] sm:inline">
                    Local loopback inference
                  </span>
                </div>
                <div className="flex items-center gap-1.5">
                  <div className="inline-flex rounded-md border border-[#eaeaea] bg-white p-0.5">
                    <button
                      type="button"
                      onClick={() => setResponseView("preview")}
                      className={`btn-press rounded px-2 py-0.5 text-[11px] font-medium ${
                        responseView === "preview"
                          ? "bg-[#111111] text-white"
                          : "text-[#787774] hover:text-[#111111]"
                      }`}
                    >
                      Preview
                    </button>
                    <button
                      type="button"
                      onClick={() => setResponseView("raw")}
                      className={`btn-press rounded px-2 py-0.5 text-[11px] font-medium ${
                        responseView === "raw"
                          ? "bg-[#111111] text-white"
                          : "text-[#787774] hover:text-[#111111]"
                      }`}
                    >
                      Raw
                    </button>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      void navigator.clipboard
                        .writeText(String(activeTask.response))
                        .then(() => {
                          setCopiedReply(true);
                          window.setTimeout(() => setCopiedReply(false), 1500);
                        });
                    }}
                    className="btn-press btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium"
                  >
                    {copiedReply ? (
                      <>
                        <CheckIcon className="h-3 w-3 text-[#346538]" />
                        <span className="text-[#346538]">Copied</span>
                      </>
                    ) : (
                      <span>Copy</span>
                    )}
                  </button>
                </div>
              </div>

              <div className="p-6">
                {responseView === "preview" ? (
                  <MarkdownRenderer content={activeTask.response} />
                ) : (
                  <pre className="font-mono-data overflow-x-auto whitespace-pre-wrap rounded-md bg-[#f4f3ef] p-4 text-[12px] leading-relaxed text-[#2f3437]">
                    {activeTask.response}
                  </pre>
                )}
              </div>
            </div>
          )}

          {/* Event Stream */}
          {events.length > 0 && (
            <div className="surface-card divide-y divide-[#eaeaea] overflow-hidden">
              {events.map((evt, idx) => {
                const evtType = String(evt.type || evt.event_type || evt.event || "event");
                return (
                  <div key={`${evtType}-${idx}`} className="p-4">
                    <div className="mb-2 flex items-center justify-between gap-2">
                      <Badge tone={eventTone(evtType)}>{evtType}</Badge>
                      <span className="font-mono-data text-[11px] text-[#9b9a97]">
                        {formatTime(evt.timestamp || evt.ts)}
                      </span>
                    </div>
                    <pre className="font-mono-data overflow-x-auto rounded-md bg-[#f4f3ef] p-3 text-[11px] leading-relaxed text-[#2f3437]">
                      {JSON.stringify(
                        evt.payload !== undefined ? evt.payload : evt,
                        null,
                        2,
                      )}
                    </pre>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* Specialist Workers — Flat Bento Grid */}
      <section className="animate-enter stagger-2 space-y-4">
        <div className="flex items-baseline justify-between">
          <h2 className="text-[13px] font-semibold uppercase tracking-[0.06em] text-[#787774]">
            Specialist Workers
          </h2>
          <span className="text-[12px] text-[#9b9a97]">
            Direct local RPC bridges
          </span>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {WORKER_PRESETS.map((preset) => {
            const running = workerBusy === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                disabled={isReviewer || Boolean(workerBusy)}
                onClick={() => void handleRunWorker(preset)}
                className="surface-card surface-card-interactive btn-press flex flex-col items-start justify-between p-4 text-left disabled:cursor-not-allowed disabled:opacity-55"
              >
                <div className="space-y-1">
                  <div className="text-[13px] font-medium text-[#111111]">
                    {preset.title}
                  </div>
                  <div className="text-[11px] text-[#787774]">
                    {preset.subtitle}
                  </div>
                </div>
                <div className="mt-4">
                  <Badge tone={running ? "blue" : "neutral"}>
                    {running ? "Running" : preset.action}
                  </Badge>
                </div>
              </button>
            );
          })}
        </div>

        {workerResult && (
          <div className="surface-card p-4">
            <div className="mb-2 flex items-center justify-between">
              <Badge tone="green">
                Worker Result · {workerResult.worker || "rpc"}
              </Badge>
              <button
                type="button"
                onClick={() => setWorkerResult(null)}
                className="btn-press btn-ghost px-2 py-0.5 text-[11px]"
              >
                Dismiss
              </button>
            </div>
            <pre className="font-mono-data overflow-x-auto rounded-md bg-[#f4f3ef] p-3 text-[11px] leading-relaxed text-[#2f3437]">
              {JSON.stringify(workerResult, null, 2)}
            </pre>
          </div>
        )}
      </section>
    </div>
  );
}
