import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import { Badge } from "../components/Badge";
import {
  ArrowUpIcon,
  CheckIcon,
  CloseIcon,
  DownloadIcon,
  ImageIcon,
  RefreshIcon,
} from "../components/Icons";
import { MarkdownRenderer } from "../components/MarkdownRenderer";
import {
  cancelTask,
  downloadArtifact,
  listArtifacts,
  streamAgentRun,
  streamChat,
  undoTask,
} from "../services/api";
import type {
  AppView,
  ArtifactItem,
  ChatTurn,
  Session,
  TaskMode,
  ToolCallTrace,
} from "../types/api";

interface WorkbenchPageProps {
  session: Session;
  onRefreshNetwork: () => void;
  onNavigate?: (view: AppView) => void;
  prefillPrompt?: string | null;
  onConsumePrefill?: () => void;
}

interface AttachedImage {
  id: string;
  name: string;
  sizeBytes: number;
  dataUrl: string;
  base64: string;
  isHeic: boolean;
}

const MODES: Array<{ value: TaskMode; label: string }> = [
  { value: "request_review", label: "Review Gate" },
  { value: "plan", label: "Plan Only" },
  { value: "sandbox_auto", label: "Sandbox Auto" },
];

const WORKSPACE_SHORTCUTS: Array<{
  view: AppView;
  title: string;
  subtitle: string;
  tag: string;
}> = [
  {
    view: "knowledge",
    title: "Knowledge Base",
    subtitle: "Upload SOPs & search local RAG",
    tag: "RAG",
  },
  {
    view: "ocr",
    title: "OCR & P&ID Studio",
    subtitle: "Extract scans, tile P&IDs & route pages",
    tag: "GLM-OCR",
  },
  {
    view: "sandbox",
    title: "Sandbox & Deliverables",
    subtitle: "Python sandbox · .docx / .xlsx / .pptx",
    tag: "OFFICE",
  },
  {
    view: "audit",
    title: "Audit & Compliance",
    subtitle: "Hash chain & zero-egress proof",
    tag: "SHA-256",
  },
  {
    view: "models",
    title: "Models & Hardware",
    subtitle: "qwen3.5 · glm-ocr · gemma4",
    tag: "OLLAMA",
  },
];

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

function newConversationId(): string {
  return `conv-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

export function WorkbenchPage({
  session,
  onRefreshNetwork,
  onNavigate,
  prefillPrompt,
  onConsumePrefill,
}: WorkbenchPageProps) {
  const isReviewer = session.role === "reviewer";
  const fileInputRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  const [conversationId, setConversationId] = useState<string>(() => newConversationId());
  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [prompt, setPrompt] = useState("");
  const [mode, setMode] = useState<TaskMode>("request_review");
  const [agentMode, setAgentMode] = useState(false);
  const [images, setImages] = useState<AttachedImage[]>([]);
  const [isDragging, setIsDragging] = useState(false);

  const [busy, setBusy] = useState(false);
  const [livePhase, setLivePhase] = useState<string>("");
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [rawTurns, setRawTurns] = useState<Record<string, boolean>>({});
  const [error, setError] = useState("");

  const [artifacts, setArtifacts] = useState<ArtifactItem[]>([]);

  const refreshArtifacts = useCallback(async () => {
    try {
      const res = await listArtifacts(session.token);
      setArtifacts(res.artifacts ?? []);
    } catch {
      // ignore if daemon unreachable
    }
  }, [session.token]);

  useEffect(() => {
    void refreshArtifacts();
  }, [refreshArtifacts]);

  useEffect(() => {
    if (prefillPrompt) {
      setPrompt(prefillPrompt);
      onConsumePrefill?.();
    }
  }, [prefillPrompt, onConsumePrefill]);

  useEffect(() => {
    if (!busy) return;
    const startedAt = Date.now();
    setElapsedSec(0);
    const id = window.setInterval(() => {
      setElapsedSec((Date.now() - startedAt) / 1000);
    }, 150);
    return () => window.clearInterval(id);
  }, [busy]);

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
    setImages((prev) => prev.filter((img) => img.id !== id));
  }

  async function handleStop() {
    abortRef.current?.abort();
    if (activeTaskId) {
      try {
        await cancelTask(session.token, activeTaskId);
      } catch {
        // ignore cancel race
      }
    }
    setLivePhase("Stopped");
    setBusy(false);
  }

  function handleNewChat() {
    if (busy) void handleStop();
    setConversationId(newConversationId());
    setTurns([]);
    setError("");
    setActiveTaskId(null);
    setLivePhase("");
  }

  async function submitTask() {
    const cleanPrompt =
      prompt.trim() ||
      (images.length > 0 ? "Analyze the attached image carefully." : "");
    if (!cleanPrompt || isReviewer || busy) return;

    const attached = [...images];
    const userTurn: ChatTurn = {
      id: `u-${Date.now()}`,
      role: "user",
      content: cleanPrompt,
      images: attached.map((img) => img.name),
    };
    const assistantId = `a-${Date.now() + 1}`;
    const assistantTurn: ChatTurn = {
      id: assistantId,
      role: "assistant",
      content: "",
      streaming: true,
    };

    setError("");
    setPrompt("");
    setImages([]);
    setTurns((prev) => [...prev, userTurn, assistantTurn]);
    setBusy(true);
    setLivePhase("Routing task...");

    const controller = new AbortController();
    abortRef.current = controller;
    const t0 = performance.now();
    let streamedText = "";
    let selectedModel = "";
    let toolCalls: ToolCallTrace[] = [];
    let wroteArtifact = false;

    const handleEvent = (evt: {
      task_id?: string;
      event?: string;
      event_type?: string;
      payload?: Record<string, unknown>;
    }) => {
      if (evt.task_id) setActiveTaskId(evt.task_id);
      const payload = evt.payload ?? {};
      const evtName = evt.event || evt.event_type || "";

      if (evtName === "model_selected") {
        selectedModel = String(payload.model || "");
        setLivePhase(
          agentMode
            ? `Agent ready (${selectedModel})`
            : `Model selected: ${selectedModel}`,
        );
        setTurns((prev) =>
          prev.map((t) =>
            t.id === assistantId
              ? { ...t, model: selectedModel, taskId: evt.task_id }
              : t,
          ),
        );
      } else if (evtName === "model_loading") {
        setLivePhase(`Loading ${String(payload.model || selectedModel)}...`);
      } else if (evtName === "agent_step") {
        setLivePhase(
          `Agent step ${String(payload.turn || 1)}/${String(payload.max_turns || 6)}...`,
        );
      } else if (evtName === "tool_call") {
        const toolName = String(payload.tool || "tool");
        setLivePhase(`Running tool: ${toolName}...`);
        toolCalls = [
          ...toolCalls,
          {
            id: `tc-${toolCalls.length + 1}`,
            tool: toolName,
            args: (payload.args as Record<string, unknown>) ?? {},
          },
        ];
        setTurns((prev) =>
          prev.map((t) =>
            t.id === assistantId ? { ...t, toolCalls: [...toolCalls] } : t,
          ),
        );
      } else if (evtName === "tool_result") {
        const toolName = String(payload.tool || "");
        let idx = -1;
        for (let i = toolCalls.length - 1; i >= 0; i--) {
          if (toolCalls[i].tool === toolName && toolCalls[i].ok === undefined) {
            idx = i;
            break;
          }
        }
        if (idx >= 0) {
          toolCalls[idx] = {
            ...toolCalls[idx],
            ok: Boolean(payload.ok),
            durationMs: Number(payload.duration_ms ?? 0),
            result: payload.result,
          };
          setTurns((prev) =>
            prev.map((t) =>
              t.id === assistantId ? { ...t, toolCalls: [...toolCalls] } : t,
            ),
          );
        }
      } else if (evtName === "token_delta") {
        const delta = String(payload.delta || "");
        streamedText += delta;
        setLivePhase(`Streaming from ${selectedModel || "local model"}...`);
        setTurns((prev) =>
          prev.map((t) =>
            t.id === assistantId ? { ...t, content: streamedText } : t,
          ),
        );
      } else if (evtName === "file_written") {
        wroteArtifact = true;
        setLivePhase(`Saved ${String(payload.path || "artifact")}`);
        setTurns((prev) =>
          prev.map((t) =>
            t.id === assistantId ? { ...t, hasArtifacts: true } : t,
          ),
        );
        void refreshArtifacts();
      } else if (evtName === "model_error") {
        setError(String(payload.error || "Local model error"));
      } else if (evtName === "task_completed") {
        const dur = (performance.now() - t0) / 1000;
        setTurns((prev) =>
          prev.map((t) =>
            t.id === assistantId
              ? { ...t, streaming: false, durationSec: dur, hasArtifacts: wroteArtifact }
              : t,
          ),
        );
        void refreshArtifacts();
        onRefreshNetwork();
      }
    };

    try {
      if (agentMode && attached.length === 0) {
        await streamAgentRun(
          session.token,
          { prompt: cleanPrompt, mode },
          handleEvent,
          controller.signal,
        );
      } else {
        await streamChat(
          session.token,
          {
            prompt: cleanPrompt,
            conversation_id: conversationId,
            images: attached.map((img) => img.base64),
            has_image_or_pdf: attached.length > 0,
          },
          handleEvent,
          controller.signal,
        );
      }
    } catch (err) {
      if ((err as { name?: string }).name !== "AbortError") {
        setError(err instanceof Error ? err.message : "Streaming request failed.");
      }
      setTurns((prev) =>
        prev.map((t) =>
          t.id === assistantId ? { ...t, streaming: false } : t,
        ),
      );
    } finally {
      setBusy(false);
      setLivePhase("");
      setActiveTaskId(null);
      abortRef.current = null;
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

  async function handleDownload(item: ArtifactItem) {
    try {
      await downloadArtifact(session.token, item.path, item.name);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Download failed.");
    }
  }

  return (
    <div className="space-y-8">
      {/* Editorial Header */}
      <header className="animate-enter flex flex-wrap items-end justify-between gap-4">
        <div className="space-y-2">
          <h1 className="font-editorial text-[34px] text-[#111111]">
            What would you like to run?
          </h1>
          <p className="text-[14px] text-[#787774]">
            Live streaming, multi-turn memory, vision/HEIC, and zero external
            egress.
          </p>
        </div>
        {turns.length > 0 && (
          <button
            type="button"
            onClick={handleNewChat}
            className="btn-press btn-secondary px-3 py-1.5 text-[12px] font-medium"
          >
            New chat
          </button>
        )}
      </header>

      {isReviewer && (
        <div className="rounded-lg border border-[#efe2ba] bg-[#fbf3db] px-4 py-3 text-[13px] text-[#956400]">
          Signed in as <strong className="font-medium">Reviewer</strong> —
          read-only access is active.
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

      {/* Multi-turn Conversation Thread */}
      {turns.length > 0 && (
        <section className="space-y-4">
          {turns.map((turn) => {
            if (turn.role === "user") {
              return (
                <div
                  key={turn.id}
                  className="ml-auto max-w-[85%] rounded-xl border border-[#eaeaea] bg-[#f4f3ef] px-4 py-3 text-[14px] text-[#111111]"
                >
                  {turn.images && turn.images.length > 0 && (
                    <div className="mb-1.5 flex flex-wrap gap-1.5">
                      {turn.images.map((name) => (
                        <Badge key={name} tone="blue">
                          {name}
                        </Badge>
                      ))}
                    </div>
                  )}
                  <div className="whitespace-pre-wrap">{turn.content}</div>
                </div>
              );
            }

            const showRaw = Boolean(rawTurns[turn.id]);
            return (
              <article key={turn.id} className="surface-card overflow-hidden">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#eaeaea] bg-[#fbfbfa] px-5 py-2.5">
                  <div className="flex items-center gap-2">
                    {turn.streaming && (
                      <span className="animate-soft-pulse h-2 w-2 rounded-full bg-[#1f6c9f]" />
                    )}
                    <Badge tone={turn.streaming ? "blue" : "green"}>
                      {turn.streaming
                        ? livePhase || "Working..."
                        : `Response · ${turn.model || "local"}`}
                    </Badge>
                    {turn.streaming ? (
                      <span className="font-mono-data text-[11px] text-[#787774]">
                        {elapsedSec.toFixed(1)}s
                      </span>
                    ) : turn.durationSec !== undefined ? (
                      <span className="font-mono-data text-[11px] text-[#9b9a97]">
                        {turn.durationSec.toFixed(1)}s
                      </span>
                    ) : null}
                  </div>

                  <div className="flex items-center gap-1.5">
                    <div className="inline-flex rounded-md border border-[#eaeaea] bg-white p-0.5">
                      <button
                        type="button"
                        onClick={() =>
                          setRawTurns((p) => ({ ...p, [turn.id]: false }))
                        }
                        className={`btn-press rounded px-2 py-0.5 text-[11px] font-medium ${
                          !showRaw
                            ? "bg-[#111111] text-white"
                            : "text-[#787774] hover:text-[#111111]"
                        }`}
                      >
                        Preview
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          setRawTurns((p) => ({ ...p, [turn.id]: true }))
                        }
                        className={`btn-press rounded px-2 py-0.5 text-[11px] font-medium ${
                          showRaw
                            ? "bg-[#111111] text-white"
                            : "text-[#787774] hover:text-[#111111]"
                        }`}
                      >
                        Raw
                      </button>
                    </div>
                    {turn.hasArtifacts && turn.taskId && !turn.streaming && (
                      <button
                        type="button"
                        onClick={() => {
                          void undoTask(session.token, turn.taskId!).then(() => {
                            void refreshArtifacts();
                          });
                        }}
                        className="btn-press btn-secondary px-2.5 py-1 text-[11px] font-medium text-[#9f2f2d]"
                      >
                        Undo files
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={!turn.content}
                      onClick={() => {
                        void navigator.clipboard
                          .writeText(turn.content)
                          .then(() => {
                            setCopiedId(turn.id);
                            window.setTimeout(() => setCopiedId(null), 1500);
                          });
                      }}
                      className="btn-press btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium"
                    >
                      {copiedId === turn.id ? (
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

                {turn.toolCalls && turn.toolCalls.length > 0 && (
                  <div className="space-y-2 border-b border-[#eaeaea] bg-[#fbfbfa] px-5 py-3">
                    {turn.toolCalls.map((tc) => (
                      <details
                        key={tc.id}
                        className="rounded-lg border border-[#eaeaea] bg-white px-3.5 py-2"
                      >
                        <summary className="flex cursor-pointer list-none items-center justify-between gap-2 text-[12px]">
                          <span className="flex items-center gap-2">
                            <Badge
                              tone={
                                tc.ok === true
                                  ? "green"
                                  : tc.ok === false
                                    ? "red"
                                    : "blue"
                              }
                            >
                              {tc.ok === true
                                ? "Tool OK"
                                : tc.ok === false
                                  ? "Tool Err"
                                  : "Running"}
                            </Badge>
                            <span className="font-mono-data font-medium text-[#111111]">
                              {tc.tool}
                            </span>
                          </span>
                          {tc.durationMs !== undefined && (
                            <span className="font-mono-data text-[11px] text-[#9b9a97]">
                              {tc.durationMs}ms
                            </span>
                          )}
                        </summary>
                        <pre className="font-mono-data mt-2 overflow-x-auto rounded bg-[#f4f3ef] p-2.5 text-[11px] text-[#2f3437]">
                          {JSON.stringify(
                            { args: tc.args, result: tc.result },
                            null,
                            2,
                          )}
                        </pre>
                      </details>
                    ))}
                  </div>
                )}

                <div className="p-6">
                  {!turn.content && turn.streaming ? (
                    <p className="text-[13px] text-[#9b9a97]">
                      {livePhase || "Thinking..."}
                    </p>
                  ) : showRaw ? (
                    <pre className="font-mono-data overflow-x-auto whitespace-pre-wrap rounded-md bg-[#f4f3ef] p-4 text-[12px] leading-relaxed text-[#2f3437]">
                      {turn.content}
                    </pre>
                  ) : (
                    <MarkdownRenderer content={turn.content} />
                  )}
                </div>
              </article>
            );
          })}
        </section>
      )}

      {/* Composer */}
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
                  <div className="font-mono-data flex h-10 w-10 items-center justify-center rounded border border-[#eaeaea] bg-[#f4f3ef] text-[10px] font-semibold text-[#55544f]">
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
          rows={turns.length > 0 ? 3 : 4}
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          onPaste={handlePaste}
          onKeyDown={handleKeyDown}
          disabled={isReviewer || busy}
          placeholder={
            isReviewer
              ? "Read-only reviewer session"
              : turns.length > 0
                ? "Ask a follow-up..."
                : "Describe a task, or paste / drag & drop an image for vision..."
          }
          className="w-full resize-none bg-transparent px-5 pt-5 pb-3 text-[15px] leading-relaxed text-[#111111] placeholder-[#9b9a97] outline-none disabled:cursor-not-allowed disabled:opacity-60"
        />

        {agentMode && images.length > 0 && (
          <div className="border-t border-[#efe2ba] bg-[#fbf3db]/60 px-5 py-1.5 text-[11px] text-[#956400]">
            Image attached — running through Vision streaming mode instead of text-only tool loop.
          </div>
        )}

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
              onClick={() => setAgentMode((v) => !v)}
              className={`btn-press rounded-md border px-2.5 py-1 text-[12px] font-medium ${
                agentMode
                  ? "border-[#dce7da] bg-[#edf3ec] text-[#346538]"
                  : "border-[#eaeaea] bg-white text-[#787774] hover:text-[#111111]"
              }`}
            >
              {agentMode ? "Agent: On" : "Agent Mode"}
            </button>

            <button
              type="button"
              disabled={isReviewer || busy}
              onClick={() => fileInputRef.current?.click()}
              className={`btn-press ml-1 inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-[12px] ${
                images.length > 0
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

          <div className="flex items-center gap-2">
            {busy ? (
              <button
                type="button"
                onClick={() => void handleStop()}
                className="btn-press inline-flex h-8 items-center gap-1.5 rounded-md border border-[#f4d4d4] bg-[#fdebeb] px-3 text-[12px] font-medium text-[#9f2f2d]"
              >
                <CloseIcon className="h-3.5 w-3.5" />
                Stop
              </button>
            ) : (
              <>
                <span className="hidden items-center gap-1 text-[11px] text-[#9b9a97] sm:inline-flex">
                  <kbd className="kbd-key">⌘</kbd>
                  <kbd className="kbd-key">↵</kbd>
                </span>
                <button
                  type="submit"
                  disabled={
                    isReviewer || (!prompt.trim() && images.length === 0)
                  }
                  aria-label="Run task"
                  className="btn-press btn-primary inline-flex h-8 items-center gap-1.5 px-3 text-[12px] font-medium"
                >
                  <span>Run</span>
                  <ArrowUpIcon className="h-3.5 w-3.5" />
                </button>
              </>
            )}
          </div>
        </div>
      </form>

      {/* Generated Artifacts Download Panel */}
      {artifacts.length > 0 && (
        <section className="animate-enter stagger-2 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-[13px] font-semibold uppercase tracking-[0.06em] text-[#787774]">
              Generated Artifacts
            </h2>
            <button
              type="button"
              onClick={() => void refreshArtifacts()}
              className="btn-press btn-ghost inline-flex items-center gap-1 px-2 py-1 text-[11px]"
            >
              <RefreshIcon className="h-3 w-3" />
              Refresh
            </button>
          </div>
          <div className="surface-card divide-y divide-[#eaeaea] overflow-hidden">
            {artifacts.map((item) => (
              <div
                key={item.path}
                className="flex flex-wrap items-center justify-between gap-3 px-5 py-3"
              >
                <div className="min-w-0">
                  <div className="truncate font-mono-data text-[12px] font-medium text-[#111111]">
                    {item.path}
                  </div>
                  <div className="font-mono-data text-[11px] text-[#9b9a97]">
                    {formatBytes(item.size_bytes)} · sha256{" "}
                    {item.sha256.slice(0, 12)}...
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => void handleDownload(item)}
                  className="btn-press btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-[11px] font-medium"
                >
                  <DownloadIcon className="h-3.5 w-3.5" />
                  Download
                </button>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Workspace Spaces */}
      <section className="animate-enter stagger-2 space-y-4">
        <div className="flex items-baseline justify-between">
          <h2 className="text-[13px] font-semibold uppercase tracking-[0.06em] text-[#787774]">
            Workspace Spaces
          </h2>
          <span className="text-[12px] text-[#9b9a97]">Full local suite</span>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
          {WORKSPACE_SHORTCUTS.map((card) => (
            <button
              key={card.title}
              type="button"
              onClick={() => onNavigate?.(card.view)}
              className="surface-card surface-card-interactive btn-press flex flex-col items-start justify-between p-4 text-left"
            >
              <div className="space-y-1">
                <div className="text-[13px] font-medium text-[#111111]">
                  {card.title}
                </div>
                <div className="text-[11px] text-[#787774]">
                  {card.subtitle}
                </div>
              </div>
              <div className="mt-4">
                <Badge tone="neutral">{card.tag}</Badge>
              </div>
            </button>
          ))}
        </div>
      </section>
    </div>
  );
}
