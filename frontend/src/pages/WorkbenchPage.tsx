import {
  useCallback,
  useEffect,
  useMemo,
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
  AuditIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  CopyIcon,
  CpuIcon,
  DownloadIcon,
  FileTextIcon,
  ImageIcon,
  KnowledgeIcon,
  LockIcon,
  ModelsIcon,
  PanelRightIcon,
  PlusIcon,
  PresentationIcon,
  RefreshIcon,
  SandboxIcon,
  ScanIcon,
  ShieldIcon,
  SparkIcon,
  StopIcon,
  TableIcon,
  TerminalIcon,
  UndoIcon,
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

export interface WorkbenchPageProps {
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

type RunStage =
  | "idle"
  | "routing"
  | "loading"
  | "tools"
  | "streaming"
  | "complete"
  | "stopped"
  | "error";

interface StarterPrompt {
  id: string;
  title: string;
  summary: string;
  prompt: string;
  mode: TaskMode;
  agentMode: boolean;
  tag: string;
  icon: typeof ShieldIcon;
}

const MODES: Array<{ value: TaskMode; label: string }> = [
  { value: "request_review", label: "Review Gate" },
  { value: "plan", label: "Plan Only" },
  { value: "sandbox_auto", label: "Sandbox Auto" },
];

const STARTER_PROMPTS: StarterPrompt[] = [
  {
    id: "psv-risk",
    title: "Summarize PSV-401 inspection risks",
    summary: "Relief valve corrosion mechanisms and turnaround interval notes",
    prompt:
      "Summarize key PSV-401 pressure relief valve inspection risks, likely corrosion mechanisms, and recommended turnaround intervals for Unit-04.",
    mode: "request_review",
    agentMode: false,
    tag: "Review",
    icon: ShieldIcon,
  },
  {
    id: "asme-shell",
    title: "Compute ASME shell design pressure",
    summary: "Run a local Python calculation per Section VIII Div 1",
    prompt:
      "Use Python in the sandbox to compute required shell thickness and MAWP per ASME Section VIII Div 1 for a carbon steel vessel (OD 2400 mm, P 1.8 MPa, S 138 MPa, E 0.85).",
    mode: "sandbox_auto",
    agentMode: true,
    tag: "Agent",
    icon: TerminalIcon,
  },
  {
    id: "approval-note",
    title: "Draft Unit-04 approval note outline",
    summary: "Structured engineering memo with scope, risks, and sign-off table",
    prompt:
      "Draft a structured engineering approval note outline for Unit-04 heat exchanger retubing, including scope, risk matrix, downtime window, and sign-off table.",
    mode: "plan",
    agentMode: false,
    tag: "Plan",
    icon: FileTextIcon,
  },
  {
    id: "zero-egress",
    title: "Explain local zero-egress architecture",
    summary: "How inference, sandboxes, and SHA-256 logs stay offline",
    prompt:
      "Explain how LocalCodex enforces zero external egress across local model inference, sandboxed workers, and the SHA-256 hash-chained audit ledger.",
    mode: "request_review",
    agentMode: false,
    tag: "System",
    icon: CpuIcon,
  },
];

const WORKSPACE_JUMPS: Array<{
  view: AppView;
  label: string;
  shortcut: string;
  icon: typeof KnowledgeIcon;
}> = [
  { view: "knowledge", label: "Knowledge", shortcut: "2", icon: KnowledgeIcon },
  { view: "ocr", label: "OCR Studio", shortcut: "3", icon: ScanIcon },
  { view: "sandbox", label: "Sandbox", shortcut: "4", icon: SandboxIcon },
  { view: "models", label: "Models", shortcut: "5", icon: ModelsIcon },
  { view: "audit", label: "Audit", shortcut: "6", icon: AuditIcon },
];

const PHASE_NODES = [
  { id: "route", label: "Route" },
  { id: "model", label: "Model" },
  { id: "tools", label: "Tools" },
  { id: "stream", label: "Stream" },
] as const;

const STAGE_META: Record<RunStage, { label: string; tone: BadgeTone }> = {
  idle: { label: "Ready", tone: "neutral" },
  routing: { label: "Routing", tone: "blue" },
  loading: { label: "Loading", tone: "blue" },
  tools: { label: "Tool Call", tone: "yellow" },
  streaming: { label: "Streaming", tone: "blue" },
  complete: { label: "Complete", tone: "green" },
  stopped: { label: "Stopped", tone: "yellow" },
  error: { label: "Error", tone: "red" },
};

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

function shortConvId(id: string): string {
  if (id.length <= 14) return id;
  return `${id.slice(0, 8)}...${id.slice(-4)}`;
}

function getFileExtension(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot < 0 || dot === name.length - 1) return "FILE";
  return name.slice(dot + 1).toUpperCase().slice(0, 5);
}

function getArtifactVisual(ext: string): {
  icon: typeof FileTextIcon;
  tone: BadgeTone;
} {
  switch (ext) {
    case "XLSX":
    case "XLS":
    case "CSV":
      return { icon: TableIcon, tone: "green" };
    case "PPTX":
    case "PPT":
      return { icon: PresentationIcon, tone: "yellow" };
    case "PY":
    case "SH":
    case "JS":
    case "TS":
    case "JSON":
      return { icon: TerminalIcon, tone: "blue" };
    case "DOCX":
    case "DOC":
    case "PDF":
    case "MD":
    case "TXT":
      return { icon: FileTextIcon, tone: "neutral" };
    default:
      return { icon: FileTextIcon, tone: "neutral" };
  }
}

function estimateTokensPerSec(content: string, durationSec?: number): number | null {
  if (!content || durationSec === undefined || durationSec <= 0.2) return null;
  const estTokens = Math.max(1, content.length / 4);
  return Math.max(1, Math.round(estTokens / durationSec));
}

function PhaseProgressTrack({
  stage,
  visitedTools,
  visitedModel,
  visitedStream,
}: {
  stage: RunStage;
  visitedTools: boolean;
  visitedModel: boolean;
  visitedStream: boolean;
}) {
  const getState = (
    nodeId: (typeof PHASE_NODES)[number]["id"],
  ): "pending" | "active" | "done" | "skipped" | "error" => {
    if (stage === "idle") return "pending";

    if (nodeId === "route") {
      if (stage === "routing") return "active";
      if (stage === "error") return "error";
      return "done";
    }
    if (nodeId === "model") {
      if (stage === "routing") return "pending";
      if (stage === "loading") return "active";
      if (visitedModel || stage === "tools" || stage === "streaming" || stage === "complete") {
        return "done";
      }
      if (stage === "error") return "error";
      return "pending";
    }
    if (nodeId === "tools") {
      if (stage === "tools") return "active";
      if (visitedTools) return "done";
      if (stage === "streaming" || stage === "complete") return "skipped";
      return "pending";
    }
    // stream
    if (stage === "streaming") return "active";
    if (stage === "complete" && visitedStream) return "done";
    if (stage === "complete") return "done";
    if (stage === "error") return "error";
    return "pending";
  };

  const nodeStates = PHASE_NODES.map((n) => ({
    ...n,
    state: getState(n.id),
  }));

  const xs = [26, 98, 170, 242];
  const cy = 16;

  const strokeFor = (state: "pending" | "active" | "done" | "skipped" | "error") => {
    if (state === "done") return "#23533a";
    if (state === "active") return "#1b5073";
    if (state === "error") return "#8c2624";
    return "#cfcbc0";
  };

  const fillFor = (state: "pending" | "active" | "done" | "skipped" | "error") => {
    if (state === "done") return "#23533a";
    if (state === "active") return "#e5f0f7";
    if (state === "error") return "#f9e7e7";
    if (state === "skipped") return "#f2f0ea";
    return "#ffffff";
  };

  return (
    <svg
      viewBox="0 0 268 48"
      className="h-12 w-full"
      role="img"
      aria-label={`Pipeline stage: ${STAGE_META[stage].label}`}
    >
      <title>Execution phase track: {STAGE_META[stage].label}</title>
      {nodeStates.slice(0, -1).map((node, i) => {
        const next = nodeStates[i + 1];
        const connectorDone =
          node.state === "done" &&
          (next.state === "done" || next.state === "active" || next.state === "skipped");
        return (
          <line
            key={`line-${node.id}`}
            x1={xs[i] + 8}
            y1={cy}
            x2={xs[i + 1] - 8}
            y2={cy}
            stroke={connectorDone ? "#23533a" : next.state === "active" ? "#1b5073" : "#e4e1d8"}
            strokeWidth={connectorDone ? 1.8 : 1.5}
            strokeDasharray={next.state === "skipped" ? "3 3" : undefined}
            className={next.state === "active" ? "animate-flow-dash" : undefined}
          />
        );
      })}
      {nodeStates.map((node, i) => (
        <g key={node.id}>
          {node.state === "active" && (
            <circle
              cx={xs[i]}
              cy={cy}
              r={10.5}
              fill="none"
              stroke="#1b5073"
              strokeOpacity={0.28}
              strokeWidth={1.5}
              className="animate-soft-pulse"
            />
          )}
          <circle
            cx={xs[i]}
            cy={cy}
            r={6.5}
            fill={fillFor(node.state)}
            stroke={strokeFor(node.state)}
            strokeWidth={1.5}
          />
          {node.state === "done" && (
            <path
              d={`M ${xs[i] - 2.6} ${cy + 0.1} L ${xs[i] - 0.7} ${cy + 2} L ${xs[i] + 2.8} ${cy - 2}`}
              fill="none"
              stroke="#ffffff"
              strokeWidth={1.5}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          )}
          {node.state === "active" && (
            <circle cx={xs[i]} cy={cy} r={2.3} fill="#1b5073" />
          )}
          {node.state === "error" && (
            <circle cx={xs[i]} cy={cy} r={2.2} fill="#8c2624" />
          )}
          <text
            x={xs[i]}
            y={39}
            textAnchor="middle"
            fontSize={10}
            fontFamily="var(--font-mono)"
            fill={
              node.state === "active"
                ? "#1b5073"
                : node.state === "done"
                  ? "#141310"
                  : "#5c5950"
            }
            fontWeight={node.state === "active" || node.state === "done" ? 600 : 400}
          >
            {node.label}
          </text>
        </g>
      ))}
    </svg>
  );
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
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const threadEndRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const stickToBottomRef = useRef(true);

  const [conversationId, setConversationId] = useState<string>(() => newConversationId());
  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [prompt, setPrompt] = useState("");
  const [mode, setMode] = useState<TaskMode>("request_review");
  const [agentMode, setAgentMode] = useState(false);
  const [images, setImages] = useState<AttachedImage[]>([]);
  const [isDragging, setIsDragging] = useState(false);

  const [busy, setBusy] = useState(false);
  const [runStage, setRunStage] = useState<RunStage>("idle");
  const [visitedModel, setVisitedModel] = useState(false);
  const [visitedTools, setVisitedTools] = useState(false);
  const [visitedStream, setVisitedStream] = useState(false);
  const [livePhase, setLivePhase] = useState<string>("");
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);
  const [activeModel, setActiveModel] = useState<string>("");
  const [elapsedSec, setElapsedSec] = useState(0);
  const [lastDurationSec, setLastDurationSec] = useState<number | null>(null);

  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [rawTurns, setRawTurns] = useState<Record<string, boolean>>({});
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});
  const [confirmUndoTaskId, setConfirmUndoTaskId] = useState<string | null>(null);
  const [undoBusyTaskId, setUndoBusyTaskId] = useState<string | null>(null);
  const [undoneTaskIds, setUndoneTaskIds] = useState<Record<string, boolean>>({});
  const [error, setError] = useState("");
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);

  const [artifacts, setArtifacts] = useState<ArtifactItem[]>([]);
  const [artifactsRefreshing, setArtifactsRefreshing] = useState(false);

  // Split-pane Inspector drawer state: manual override takes priority over smart default
  const [isWideDesktop, setIsWideDesktop] = useState<boolean>(() =>
    typeof window !== "undefined" ? window.innerWidth >= 1280 : false,
  );
  const [inspectorPref, setInspectorPref] = useState<boolean | null>(null);
  const inspectorOpen =
    inspectorPref ?? (isWideDesktop && (turns.length > 0 || artifacts.length > 0));

  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(min-width: 1280px)");
    const sync = () => setIsWideDesktop(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);

  // Close mobile overlay drawer with Escape
  useEffect(() => {
    if (!inspectorOpen || isWideDesktop) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") {
        setInspectorPref(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [inspectorOpen, isWideDesktop]);

  // Auto-resize composer textarea smoothly up to 240px
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    const minHeight = turns.length > 0 ? 68 : 96;
    const nextHeight = Math.min(240, Math.max(minHeight, el.scrollHeight));
    el.style.height = `${nextHeight}px`;
  }, [prompt, turns.length]);

  const refreshArtifacts = useCallback(async () => {
    setArtifactsRefreshing(true);
    try {
      const res = await listArtifacts(session.token);
      setArtifacts(res.artifacts ?? []);
    } catch {
      // ignore if daemon unreachable
    } finally {
      setArtifactsRefreshing(false);
    }
  }, [session.token]);

  useEffect(() => {
    void refreshArtifacts();
  }, [refreshArtifacts]);

  useEffect(() => {
    if (prefillPrompt) {
      setPrompt(prefillPrompt);
      onConsumePrefill?.();
      window.setTimeout(() => textareaRef.current?.focus(), 20);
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

  // Smart auto-scroll tracking
  useEffect(() => {
    const handleScroll = () => {
      const distanceFromBottom =
        document.documentElement.scrollHeight -
        window.innerHeight -
        window.scrollY;
      const nearBottom = distanceFromBottom < 180;
      stickToBottomRef.current = nearBottom;
      setShowJumpToLatest(!nearBottom && turns.length > 0);
    };
    window.addEventListener("scroll", handleScroll, { passive: true });
    return () => window.removeEventListener("scroll", handleScroll);
  }, [turns.length]);

  const latestTurnContentLength = turns.length
    ? turns[turns.length - 1].content.length
    : 0;

  useEffect(() => {
    if (!busy || !stickToBottomRef.current) return;
    threadEndRef.current?.scrollIntoView({ behavior: "auto", block: "end" });
  }, [busy, turns.length, latestTurnContentLength]);

  const latestModel = useMemo(() => {
    if (activeModel) return activeModel;
    for (let i = turns.length - 1; i >= 0; i--) {
      if (turns[i].model) return turns[i].model!;
    }
    return "auto-routed";
  }, [activeModel, turns]);

  function copyText(key: string, value: string) {
    if (!value) return;
    void navigator.clipboard.writeText(value).then(() => {
      setCopiedKey(key);
      window.setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? null : prev));
      }, 1600);
    });
  }

  function scrollToLatest() {
    stickToBottomRef.current = true;
    setShowJumpToLatest(false);
    threadEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }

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

  function applyStarterPrompt(starter: StarterPrompt) {
    if (isReviewer || busy) return;
    setPrompt(starter.prompt);
    setMode(starter.mode);
    setAgentMode(starter.agentMode);
    setError("");
    window.setTimeout(() => textareaRef.current?.focus(), 20);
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
    setRunStage("stopped");
    setBusy(false);
  }

  function handleNewChat() {
    if (busy) void handleStop();
    setConversationId(newConversationId());
    setTurns([]);
    setError("");
    setActiveTaskId(null);
    setActiveModel("");
    setLivePhase("");
    setRunStage("idle");
    setVisitedModel(false);
    setVisitedTools(false);
    setVisitedStream(false);
    setLastDurationSec(null);
    setConfirmUndoTaskId(null);
    setShowJumpToLatest(false);
    stickToBottomRef.current = true;
    window.setTimeout(() => textareaRef.current?.focus(), 20);
  }

  async function handleConfirmUndo(taskId: string) {
    setUndoBusyTaskId(taskId);
    setError("");
    try {
      await undoTask(session.token, taskId);
      setUndoneTaskIds((prev) => ({ ...prev, [taskId]: true }));
      setConfirmUndoTaskId(null);
      await refreshArtifacts();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not undo task files.");
    } finally {
      setUndoBusyTaskId(null);
    }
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

    stickToBottomRef.current = true;
    setShowJumpToLatest(false);
    setError("");
    setPrompt("");
    setImages([]);
    setConfirmUndoTaskId(null);
    setTurns((prev) => [...prev, userTurn, assistantTurn]);
    setBusy(true);
    setRunStage("routing");
    setVisitedModel(false);
    setVisitedTools(false);
    setVisitedStream(false);
    setLivePhase("Routing task...");

    const controller = new AbortController();
    abortRef.current = controller;
    const t0 = performance.now();
    let streamedText = "";
    let selectedModel = "";
    let toolCalls: ToolCallTrace[] = [];
    let wroteArtifact = false;
    let sawError = false;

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
        setActiveModel(selectedModel);
        setVisitedModel(true);
        setRunStage("loading");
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
        setVisitedModel(true);
        setRunStage("loading");
        setLivePhase(`Loading ${String(payload.model || selectedModel)}...`);
      } else if (evtName === "agent_step") {
        setVisitedTools(true);
        setRunStage("tools");
        setLivePhase(
          `Agent step ${String(payload.turn || 1)}/${String(payload.max_turns || 6)}...`,
        );
      } else if (evtName === "tool_call") {
        const toolName = String(payload.tool || "tool");
        setVisitedTools(true);
        setRunStage("tools");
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
        setVisitedStream(true);
        setRunStage("streaming");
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
        sawError = true;
        setRunStage("error");
        setError(String(payload.error || "Local model error"));
      } else if (evtName === "task_completed") {
        const dur = (performance.now() - t0) / 1000;
        setLastDurationSec(dur);
        if (!sawError) setRunStage("complete");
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
      if ((err as { name?: string }).name === "AbortError") {
        setRunStage("stopped");
      } else {
        setRunStage("error");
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

  const stageMeta = STAGE_META[runStage];
  const displayDuration = busy ? elapsedSec : lastDurationSec;
  const userTurnCount = turns.filter((t) => t.role === "user").length;
  const modeLabel = MODES.find((m) => m.value === mode)?.label ?? mode;

  const inspectorBody = (
    <div className="surface-card flex max-h-[calc(100dvh-96px)] flex-col overflow-hidden">
      {/* Drawer Header */}
      <div className="flex items-center justify-between border-b border-[#e4e1d8] bg-[#f8f7f3] px-4 py-3">
        <div className="flex items-center gap-2">
          <PanelRightIcon className="h-3.5 w-3.5 text-[#5c5950]" />
          <h2 className="text-[12px] font-semibold text-[#141310]">
            Session Inspector
          </h2>
        </div>
        <button
          type="button"
          onClick={() => setInspectorPref(false)}
          aria-label="Close session inspector"
          title="Close inspector"
          className="btn-press btn-ghost flex h-6 w-6 items-center justify-center"
        >
          <CloseIcon className="h-3.5 w-3.5" />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto divide-y divide-[#e4e1d8]">
        {/* Section 1: Live Run Telemetry */}
        <section className="space-y-3.5 p-4" aria-label="Live run telemetry">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold text-[#5c5950]">
              Run Telemetry
            </span>
            <Badge tone={stageMeta.tone} dot>
              {stageMeta.label}
            </Badge>
          </div>

          <div className="surface-inset rounded-lg px-2 py-2.5">
            <PhaseProgressTrack
              stage={runStage}
              visitedModel={visitedModel}
              visitedTools={visitedTools}
              visitedStream={visitedStream}
            />
            {livePhase && (
              <p className="mt-1 truncate px-1 font-mono-data text-[10px] text-[#5c5950]">
                {livePhase}
              </p>
            )}
          </div>

          <dl className="space-y-2 text-[12px]">
            <div className="flex items-center justify-between gap-2">
              <dt className="text-[#5c5950]">Model</dt>
              <dd className="max-w-[175px] truncate font-mono-data text-[11px] font-medium text-[#141310]">
                {latestModel}
              </dd>
            </div>
            <div className="flex items-center justify-between gap-2">
              <dt className="text-[#5c5950]">Session</dt>
              <dd>
                <button
                  type="button"
                  onClick={() => copyText("conv-id", conversationId)}
                  title={`Copy session ID: ${conversationId}`}
                  className="btn-press inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-mono-data text-[11px] text-[#141310] hover:bg-[#f2f0ea]"
                >
                  <span>{shortConvId(conversationId)}</span>
                  {copiedKey === "conv-id" ? (
                    <CheckIcon className="h-3 w-3 text-[#23533a]" />
                  ) : (
                    <CopyIcon className="h-3 w-3 text-[#6f6b61]" />
                  )}
                </button>
              </dd>
            </div>
            <div className="flex items-center justify-between gap-2">
              <dt className="text-[#5c5950]">Turns</dt>
              <dd className="font-mono-data text-[11px] text-[#141310]">
                {userTurnCount} {userTurnCount === 1 ? "prompt" : "prompts"}
              </dd>
            </div>
            <div className="flex items-center justify-between gap-2">
              <dt className="text-[#5c5950]">Elapsed</dt>
              <dd className="font-mono-data text-[11px] text-[#141310]">
                {displayDuration !== null ? `${displayDuration.toFixed(1)}s` : "—"}
              </dd>
            </div>
            <div className="flex items-center justify-between gap-2">
              <dt className="text-[#5c5950]">Policy</dt>
              <dd className="font-mono-data text-[11px] text-[#141310]">
                {modeLabel}
                {agentMode ? " · Agent" : ""}
              </dd>
            </div>
          </dl>
        </section>

        {/* Section 2: Generated Artifacts Tray */}
        <section className="p-4" aria-label="Generated artifacts">
          <div className="mb-3 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="text-[11px] font-semibold text-[#5c5950]">
                Artifacts
              </span>
              <span className="font-mono-data rounded-full bg-[#ebe8e0] px-1.5 py-0.5 text-[10px] font-medium text-[#2d2b26]">
                {artifacts.length}
              </span>
            </div>
            <button
              type="button"
              onClick={() => void refreshArtifacts()}
              disabled={artifactsRefreshing}
              aria-label="Refresh artifacts"
              title="Refresh artifacts"
              className="btn-press btn-ghost inline-flex items-center gap-1 px-2 py-1 text-[11px]"
            >
              <RefreshIcon
                className={`h-3 w-3 ${artifactsRefreshing ? "animate-soft-pulse" : ""}`}
              />
              <span>Refresh</span>
            </button>
          </div>

          {artifacts.length === 0 ? (
            <div className="surface-inset rounded-lg px-3.5 py-5 text-center">
              <p className="text-[12px] text-[#5c5950]">
                No workspace artifacts yet.
              </p>
              <p className="mt-1 text-[11px] text-[#6f6b61]">
                Files created by Agent or Sandbox runs appear here with SHA-256 verification.
              </p>
            </div>
          ) : (
            <div className="divide-y divide-[#e4e1d8]">
              {artifacts.map((item) => {
                const ext = getFileExtension(item.name);
                const visual = getArtifactVisual(ext);
                const Icon = visual.icon;
                const hashKey = `hash-${item.path}`;
                const hashCopied = copiedKey === hashKey;

                return (
                  <div key={item.path} className="space-y-2 py-3 first:pt-0 last:pb-0">
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex min-w-0 items-start gap-2">
                        <Icon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#5c5950]" />
                        <div className="min-w-0">
                          <div
                            className="truncate font-mono-data text-[12px] font-medium text-[#141310]"
                            title={item.path}
                          >
                            {item.name}
                          </div>
                          <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
                            <Badge tone={visual.tone}>{ext}</Badge>
                            <span className="font-mono-data text-[10px] text-[#5c5950]">
                              {formatBytes(item.size_bytes)}
                            </span>
                          </div>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleDownload(item)}
                        aria-label={`Download ${item.name}`}
                        title={`Download ${item.name}`}
                        className="btn-press btn-secondary flex h-7 w-7 shrink-0 items-center justify-center"
                      >
                        <DownloadIcon className="h-3.5 w-3.5" />
                      </button>
                    </div>

                    <button
                      type="button"
                      onClick={() => copyText(hashKey, item.sha256)}
                      title={`Click to copy full SHA-256: ${item.sha256}`}
                      className="btn-press flex w-full items-center justify-between gap-2 rounded bg-[#f2f0ea] px-2 py-1 text-left font-mono-data text-[10px] text-[#5c5950] hover:bg-[#ebe8e0] hover:text-[#141310]"
                    >
                      <span className="truncate">
                        sha256 {item.sha256.slice(0, 14)}...
                      </span>
                      {hashCopied ? (
                        <span className="inline-flex shrink-0 items-center gap-1 text-[#23533a]">
                          <CheckIcon className="h-2.5 w-2.5" />
                          Copied
                        </span>
                      ) : (
                        <CopyIcon className="h-2.5 w-2.5 shrink-0" />
                      )}
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </div>
  );

  return (
    <div className="relative flex w-full min-w-0 items-start gap-6">
      {/* Main Studio Column */}
      <div
        className={`mx-auto min-w-0 flex-1 space-y-6 transition-[max-width] duration-200 ${
          inspectorOpen ? "max-w-[820px]" : "max-w-[920px]"
        }`}
      >
        {/* Page Header */}
        <header className="animate-enter flex flex-wrap items-end justify-between gap-4">
          <div className="min-w-0 space-y-1.5">
            <h1
              className={`font-editorial text-[#141310] ${
                turns.length > 0 ? "text-[26px]" : "text-[34px] sm:text-[38px]"
              }`}
            >
              What would you like to run?
            </h1>
            <p className="text-[14px] text-[#5c5950]">
              {turns.length > 0
                ? `Active local session · ${shortConvId(conversationId)}`
                : "Local streaming, multi-turn memory, vision/HEIC, and zero external egress."}
            </p>
          </div>

          <div className="flex items-center gap-2">
            {turns.length > 0 && (
              <button
                type="button"
                onClick={handleNewChat}
                className="btn-press btn-secondary inline-flex h-8 items-center gap-1.5 px-3 text-[12px] font-medium"
              >
                <PlusIcon className="h-3.5 w-3.5" />
                <span>New chat</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => setInspectorPref(!inspectorOpen)}
              aria-expanded={inspectorOpen}
              aria-label="Toggle session inspector"
              className={`btn-press inline-flex h-8 items-center gap-1.5 rounded-md border px-3 text-[12px] font-medium ${
                inspectorOpen
                  ? "border-[#cfcbc0] bg-[#ebe8e0] text-[#141310]"
                  : "border-[#e4e1d8] bg-white text-[#2d2b26] hover:border-[#cfcbc0] hover:bg-[#f2f0ea]"
              }`}
            >
              <PanelRightIcon className="h-3.5 w-3.5" />
              <span>Inspector</span>
              {artifacts.length > 0 && (
                <span className="font-mono-data rounded-full bg-[#e4e1d8] px-1.5 text-[10px] text-[#141310]">
                  {artifacts.length}
                </span>
              )}
            </button>
          </div>
        </header>

        {/* Reviewer Read-Only Banner */}
        {isReviewer && (
          <div className="flex items-center gap-2.5 rounded-lg border border-[#e8d7a6] bg-[#f8f0da] px-4 py-3 text-[13px] text-[#7a5200]">
            <LockIcon className="h-4 w-4 shrink-0" />
            <span>
              Signed in as <strong className="font-semibold">Reviewer</strong> —
              read-only access is active. You can inspect threads and download artifacts.
            </span>
          </div>
        )}

        {/* Dismissible Oxide Crimson Error Alert */}
        {error && (
          <div
            role="alert"
            className="flex items-start justify-between gap-3 rounded-lg border border-[#ebc8c7] bg-[#f9e7e7] px-4 py-3 text-[13px] text-[#8c2624]"
          >
            <span className="min-w-0 leading-snug">{error}</span>
            <button
              type="button"
              onClick={() => setError("")}
              aria-label="Dismiss error"
              className="btn-press shrink-0 rounded p-0.5 text-[#8c2624] hover:bg-[#ebc8c7]/60"
            >
              <CloseIcon className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {/* Multi-turn Conversation Stream */}
        {turns.length > 0 && (
          <section className="space-y-4" aria-label="Conversation">
            {turns.map((turn) => {
              if (turn.role === "user") {
                return (
                  <div
                    key={turn.id}
                    className="animate-enter ml-auto max-w-[85%] rounded-xl border border-[#e4e1d8] bg-[#f2f0ea] px-4 py-3 text-[14px] leading-relaxed text-[#141310]"
                  >
                    {turn.images && turn.images.length > 0 && (
                      <div className="mb-2 flex flex-wrap gap-1.5">
                        {turn.images.map((name) => (
                          <Badge key={name} tone="blue">
                            <ImageIcon className="h-3 w-3" />
                            <span>{name}</span>
                          </Badge>
                        ))}
                      </div>
                    )}
                    <div className="whitespace-pre-wrap">{turn.content}</div>
                  </div>
                );
              }

              const showRaw = Boolean(rawTurns[turn.id]);
              const estTokSec = turn.streaming
                ? null
                : estimateTokensPerSec(turn.content, turn.durationSec);
              const maxToolMs = turn.toolCalls?.length
                ? Math.max(1, ...turn.toolCalls.map((tc) => tc.durationMs ?? 0))
                : 1;
              const canUndo =
                Boolean(turn.hasArtifacts) &&
                Boolean(turn.taskId) &&
                !turn.streaming &&
                !isReviewer;
              const isUndone = turn.taskId ? Boolean(undoneTaskIds[turn.taskId]) : false;
              const isConfirmingUndo =
                turn.taskId !== undefined && confirmUndoTaskId === turn.taskId;
              const isUndoBusy =
                turn.taskId !== undefined && undoBusyTaskId === turn.taskId;

              return (
                <article
                  key={turn.id}
                  className="surface-card animate-enter overflow-hidden"
                >
                  {/* Turn Header */}
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#e4e1d8] bg-[#f8f7f3] px-4 py-2.5 sm:px-5">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge
                        tone={turn.streaming ? "blue" : "green"}
                        dot={true}
                      >
                        {turn.streaming
                          ? livePhase || "Working..."
                          : "Complete"}
                      </Badge>
                      {turn.model && (
                        <span className="rounded bg-[#ebe8e0] px-1.5 py-0.5 font-mono-data text-[11px] font-medium text-[#2d2b26]">
                          {turn.model}
                        </span>
                      )}
                      {turn.streaming ? (
                        <span className="font-mono-data text-[11px] text-[#5c5950]">
                          {elapsedSec.toFixed(1)}s
                        </span>
                      ) : turn.durationSec !== undefined ? (
                        <span className="font-mono-data text-[11px] text-[#5c5950]">
                          {turn.durationSec.toFixed(1)}s
                        </span>
                      ) : null}
                      {estTokSec !== null && (
                        <span
                          className="font-mono-data text-[11px] text-[#6f6b61]"
                          title="Estimated from streamed text length divided by total elapsed seconds"
                        >
                          ~{estTokSec} tok/s est.
                        </span>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      {/* Preview / Raw segmented switch */}
                      <div className="inline-flex rounded-md bg-[#ebe8e0] p-0.5">
                        <button
                          type="button"
                          onClick={() =>
                            setRawTurns((p) => ({ ...p, [turn.id]: false }))
                          }
                          className={`btn-press rounded px-2 py-0.5 text-[11px] font-medium ${
                            !showRaw
                              ? "bg-white text-[#141310]"
                              : "text-[#5c5950] hover:text-[#141310]"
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
                              ? "bg-white text-[#141310]"
                              : "text-[#5c5950] hover:text-[#141310]"
                          }`}
                        >
                          Raw
                        </button>
                      </div>

                      {/* Two-click inline Undo Files confirmation */}
                      {canUndo && turn.taskId && (
                        isUndone ? (
                          <Badge tone="neutral">Reverted</Badge>
                        ) : isConfirmingUndo ? (
                          <div className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              disabled={isUndoBusy}
                              onClick={() => void handleConfirmUndo(turn.taskId!)}
                              className="btn-press inline-flex items-center gap-1 rounded-md border border-[#ebc8c7] bg-[#f9e7e7] px-2 py-1 text-[11px] font-medium text-[#8c2624] hover:bg-[#ebc8c7]/50 disabled:opacity-60"
                            >
                              <UndoIcon className="h-3 w-3" />
                              <span>{isUndoBusy ? "Undoing..." : "Confirm undo"}</span>
                            </button>
                            <button
                              type="button"
                              disabled={isUndoBusy}
                              onClick={() => setConfirmUndoTaskId(null)}
                              className="btn-press btn-ghost px-1.5 py-1 text-[11px]"
                            >
                              Cancel
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmUndoTaskId(turn.taskId!)}
                            className="btn-press btn-secondary inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium text-[#8c2624]"
                          >
                            <UndoIcon className="h-3 w-3" />
                            <span>Undo files</span>
                          </button>
                        )
                      )}

                      {/* Copy response */}
                      <button
                        type="button"
                        disabled={!turn.content}
                        onClick={() => copyText(`turn-${turn.id}`, turn.content)}
                        className="btn-press btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium"
                      >
                        {copiedKey === `turn-${turn.id}` ? (
                          <>
                            <CheckIcon className="h-3 w-3 text-[#23533a]" />
                            <span className="text-[#23533a]">Copied</span>
                          </>
                        ) : (
                          <>
                            <CopyIcon className="h-3 w-3 text-[#5c5950]" />
                            <span>Copy</span>
                          </>
                        )}
                      </button>
                    </div>
                  </div>

                  {/* Interactive Tool Call Step Timeline */}
                  {turn.toolCalls && turn.toolCalls.length > 0 && (
                    <div className="border-b border-[#e4e1d8] bg-[#f8f7f3]/70 px-4 py-3 sm:px-5">
                      <div className="mb-2 flex items-center justify-between">
                        <span className="text-[11px] font-semibold text-[#5c5950]">
                          Tool Call Trace · {turn.toolCalls.length}{" "}
                          {turn.toolCalls.length === 1 ? "step" : "steps"}
                        </span>
                      </div>
                      <ol className="relative space-y-2 border-l border-[#cfcbc0] pl-4">
                        {turn.toolCalls.map((tc) => {
                          const tcKey = `${turn.id}-${tc.id}`;
                          const isOpen = Boolean(expandedTools[tcKey]);
                          const isRunning = tc.ok === undefined;
                          const pct = isRunning
                            ? 35
                            : Math.max(
                                5,
                                Math.round(((tc.durationMs ?? 0) / maxToolMs) * 100),
                              );

                          const dotColor =
                            tc.ok === true
                              ? "bg-[#23533a]"
                              : tc.ok === false
                                ? "bg-[#8c2624]"
                                : "bg-[#1b5073] animate-soft-pulse";

                          const barColor =
                            tc.ok === true
                              ? "bg-[#23533a]/70"
                              : tc.ok === false
                                ? "bg-[#8c2624]/70"
                                : "bg-[#1b5073]/65 animate-soft-pulse";

                          return (
                            <li key={tc.id} className="relative">
                              <span
                                aria-hidden="true"
                                className={`absolute -left-[20.5px] top-[9px] h-2 w-2 rounded-full ring-2 ring-[#f8f7f3] ${dotColor}`}
                              />
                              <button
                                type="button"
                                onClick={() =>
                                  setExpandedTools((prev) => ({
                                    ...prev,
                                    [tcKey]: !prev[tcKey],
                                  }))
                                }
                                aria-expanded={isOpen}
                                className="btn-press flex w-full flex-col gap-1.5 rounded-md px-2 py-1.5 text-left hover:bg-[#ebe8e0]/70"
                              >
                                <div className="flex w-full items-center justify-between gap-3">
                                  <div className="flex min-w-0 items-center gap-2">
                                    {isOpen ? (
                                      <ChevronDownIcon className="h-3.5 w-3.5 shrink-0 text-[#5c5950]" />
                                    ) : (
                                      <ChevronRightIcon className="h-3.5 w-3.5 shrink-0 text-[#5c5950]" />
                                    )}
                                    <span className="truncate font-mono-data text-[12px] font-medium text-[#141310]">
                                      {tc.tool}
                                    </span>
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
                                        ? "OK"
                                        : tc.ok === false
                                          ? "Error"
                                          : "Running"}
                                    </Badge>
                                  </div>
                                  <span className="shrink-0 font-mono-data text-[11px] text-[#5c5950]">
                                    {tc.durationMs !== undefined
                                      ? `${tc.durationMs}ms`
                                      : "…"}
                                  </span>
                                </div>
                                {/* Proportional relative duration bar */}
                                <div className="ml-5 h-1.5 w-[calc(100%-1.25rem)] overflow-hidden rounded-full bg-[#e4e1d8]">
                                  <div
                                    className={`h-full rounded-full transition-[width] duration-300 ${barColor}`}
                                    style={{ width: `${pct}%` }}
                                  />
                                </div>
                              </button>

                              {isOpen && (
                                <pre className="mt-1.5 ml-5 overflow-x-auto rounded-md bg-[#f2f0ea] p-3 font-mono-data text-[11px] leading-relaxed text-[#2d2b26]">
                                  {JSON.stringify(
                                    { args: tc.args, result: tc.result },
                                    null,
                                    2,
                                  )}
                                </pre>
                              )}
                            </li>
                          );
                        })}
                      </ol>
                    </div>
                  )}

                  {/* Assistant Body */}
                  <div className="px-5 py-5 sm:px-6">
                    {!turn.content && turn.streaming ? (
                      <div className="space-y-2.5" aria-live="polite">
                        <p className="text-[13px] text-[#5c5950]">
                          {livePhase || "Preparing local inference..."}
                        </p>
                        <div className="space-y-2">
                          <div className="animate-soft-pulse h-3 w-3/4 rounded bg-[#ebe8e0]" />
                          <div className="animate-soft-pulse h-3 w-1/2 rounded bg-[#ebe8e0]" />
                        </div>
                      </div>
                    ) : showRaw ? (
                      <pre className="overflow-x-auto whitespace-pre-wrap rounded-md bg-[#f2f0ea] p-4 font-mono-data text-[12px] leading-relaxed text-[#2d2b26]">
                        {turn.content}
                        {turn.streaming && (
                          <span className="streaming-cursor" aria-hidden="true" />
                        )}
                      </pre>
                    ) : (
                      <div className="relative">
                        <MarkdownRenderer content={turn.content} />
                        {turn.streaming && (
                          <div
                            className="streaming-cursor mt-1 text-[13px] leading-none"
                            aria-hidden="true"
                          />
                        )}
                      </div>
                    )}
                  </div>
                </article>
              );
            })}
            <div ref={threadEndRef} className="h-1" />
          </section>
        )}

        {/* Jump to latest floating pill */}
        {showJumpToLatest && (
          <div className="flex justify-center">
            <button
              type="button"
              onClick={scrollToLatest}
              className="surface-elevated btn-press inline-flex items-center gap-1.5 rounded-full border border-[#cfcbc0] bg-white px-3.5 py-1.5 text-[12px] font-medium text-[#141310]"
            >
              <ChevronDownIcon className="h-3.5 w-3.5 text-[#5c5950]" />
              <span>Jump to latest</span>
            </button>
          </div>
        )}

        {/* Tactile Composer Studio */}
        <form
          onSubmit={handleFormSubmit}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          className={`surface-elevated animate-enter stagger-1 relative overflow-hidden border ${
            isDragging ? "border-[#1b5073]" : "border-[#e4e1d8]"
          }`}
        >
          {/* Blueprint Corner Registration Bracket Drop Overlay */}
          {isDragging && (
            <div className="drafting-grid pointer-events-none absolute inset-0 z-10 flex items-center justify-center opacity-[0.97]">
              <div className="relative flex items-center gap-2.5 px-8 py-5 text-[14px] font-medium text-[#1b5073]">
                <span
                  aria-hidden="true"
                  className="absolute top-0 left-0 h-4 w-4 border-t-2 border-l-2 border-[#1b5073]"
                />
                <span
                  aria-hidden="true"
                  className="absolute top-0 right-0 h-4 w-4 border-t-2 border-r-2 border-[#1b5073]"
                />
                <span
                  aria-hidden="true"
                  className="absolute bottom-0 left-0 h-4 w-4 border-b-2 border-l-2 border-[#1b5073]"
                />
                <span
                  aria-hidden="true"
                  className="absolute right-0 bottom-0 h-4 w-4 border-r-2 border-b-2 border-[#1b5073]"
                />
                <ImageIcon className="h-4 w-4" />
                <span>Drop image to attach for local vision model</span>
              </div>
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

          {/* Attached Images Strip */}
          {images.length > 0 && (
            <div className="flex flex-wrap gap-2.5 border-b border-[#e4e1d8] bg-[#f8f7f3] px-4 py-3">
              {images.map((img) => (
                <div
                  key={img.id}
                  className="flex items-center gap-2.5 rounded-lg border border-[#e4e1d8] bg-white p-1.5 pr-2.5"
                >
                  {img.isHeic ? (
                    <div className="flex h-10 w-10 items-center justify-center rounded bg-[#f2f0ea] font-mono-data text-[10px] font-semibold text-[#2d2b26]">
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
                    <div className="max-w-[140px] truncate text-[12px] font-medium text-[#141310]">
                      {img.name}
                    </div>
                    <div className="font-mono-data text-[10px] text-[#5c5950]">
                      {formatBytes(img.sizeBytes)}
                      {img.isHeic ? " · auto-PNG" : ""}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => removeImage(img.id)}
                    aria-label={`Remove ${img.name}`}
                    className="btn-press ml-1 rounded p-1 text-[#5c5950] hover:bg-[#f9e7e7] hover:text-[#8c2624]"
                  >
                    <CloseIcon className="h-3 w-3" />
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* Auto-resizing Prompt Textarea */}
          <textarea
            ref={textareaRef}
            rows={turns.length > 0 ? 2 : 3}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            onPaste={handlePaste}
            onKeyDown={handleKeyDown}
            disabled={isReviewer || busy}
            placeholder={
              isReviewer
                ? "Read-only reviewer session"
                : turns.length > 0
                  ? "Ask a follow-up, or paste / drop an image..."
                  : "Describe a task, ask an engineering question, or drop a P&ID / image..."
            }
            className="w-full resize-none overflow-y-auto bg-transparent px-5 pt-4 pb-3 text-[15px] leading-relaxed text-[#141310] placeholder-[#6f6b61] outline-none disabled:cursor-not-allowed disabled:opacity-60"
            style={{ minHeight: turns.length > 0 ? "68px" : "96px", maxHeight: "240px" }}
          />

          {/* Agent + Image Vision Override Notice */}
          {agentMode && images.length > 0 && (
            <div className="border-t border-[#e8d7a6] bg-[#f8f0da] px-5 py-1.5 text-[11px] text-[#7a5200]">
              Image attached — running through local Vision streaming instead of text-only tool loop.
            </div>
          )}

          {/* Composer Toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-2.5 border-t border-[#e4e1d8] bg-[#f8f7f3] px-3.5 py-2.5">
            <div className="flex flex-wrap items-center gap-2">
              {/* Segmented Execution Mode Control */}
              <div
                className="inline-flex rounded-md bg-[#ebe8e0] p-0.5"
                role="group"
                aria-label="Execution mode"
              >
                {MODES.map((m) => (
                  <button
                    key={m.value}
                    type="button"
                    disabled={isReviewer}
                    onClick={() => setMode(m.value)}
                    className={`btn-press rounded px-2.5 py-1 text-[12px] ${
                      mode === m.value
                        ? "bg-white font-medium text-[#141310]"
                        : "text-[#5c5950] hover:text-[#141310]"
                    }`}
                  >
                    {m.label}
                  </button>
                ))}
              </div>

              {/* Agent Mode Toggle Pill */}
              <button
                type="button"
                disabled={isReviewer || busy}
                onClick={() => setAgentMode((v) => !v)}
                aria-pressed={agentMode}
                className={`btn-press inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-[12px] font-medium ${
                  agentMode
                    ? "border-[#cfe0d4] bg-[#eaf2ec] text-[#23533a]"
                    : "border-[#e4e1d8] bg-white text-[#5c5950] hover:border-[#cfcbc0] hover:text-[#141310]"
                }`}
              >
                <span
                  aria-hidden="true"
                  className={`h-1.5 w-1.5 rounded-full ${
                    agentMode ? "bg-[#23533a]" : "bg-[#6f6b61]"
                  }`}
                />
                <SparkIcon className="h-3.5 w-3.5" />
                <span>{agentMode ? "Agent: On" : "Agent Mode"}</span>
              </button>

              {/* Attach Image Button */}
              <button
                type="button"
                disabled={isReviewer || busy}
                onClick={() => fileInputRef.current?.click()}
                className={`btn-press inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-[12px] ${
                  images.length > 0
                    ? "border-[#c5ddec] bg-[#e5f0f7] font-medium text-[#1b5073]"
                    : "border-[#e4e1d8] bg-white text-[#5c5950] hover:border-[#cfcbc0] hover:text-[#141310]"
                }`}
              >
                <ImageIcon className="h-3.5 w-3.5" />
                <span>
                  {images.length > 0
                    ? `${images.length} image${images.length > 1 ? "s" : ""}`
                    : "Attach"}
                </span>
              </button>
            </div>

            {/* Right Actions */}
            <div className="flex items-center gap-2.5">
              {!busy && prompt.length > 120 && (
                <span className="font-mono-data text-[11px] text-[#6f6b61]">
                  {prompt.length.toLocaleString()} chars
                </span>
              )}

              {busy ? (
                <button
                  type="button"
                  onClick={() => void handleStop()}
                  className="btn-press inline-flex h-8 items-center gap-1.5 rounded-md border border-[#ebc8c7] bg-[#f9e7e7] px-3 text-[12px] font-medium text-[#8c2624] hover:bg-[#ebc8c7]/50"
                >
                  <StopIcon className="h-3.5 w-3.5" />
                  <span>Stop</span>
                </button>
              ) : (
                <>
                  <span className="hidden items-center gap-1 text-[11px] text-[#6f6b61] sm:inline-flex">
                    <kbd className="kbd-key">⌘</kbd>
                    <kbd className="kbd-key">↵</kbd>
                  </span>
                  <button
                    type="submit"
                    disabled={
                      isReviewer || (!prompt.trim() && images.length === 0)
                    }
                    aria-label="Run task"
                    className="btn-press btn-primary inline-flex h-8 items-center gap-1.5 px-3.5 text-[12px] font-medium"
                  >
                    <span>Run</span>
                    <ArrowUpIcon className="h-3.5 w-3.5" />
                  </button>
                </>
              )}
            </div>
          </div>
        </form>

        {/* Compact Artifacts Footer Strip when Inspector is Closed */}
        {!inspectorOpen && artifacts.length > 0 && (
          <section
            aria-label="Recent artifacts"
            className="surface-card animate-enter flex flex-wrap items-center justify-between gap-3 px-4 py-2.5"
          >
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <span className="text-[12px] font-medium text-[#5c5950]">
                {artifacts.length}{" "}
                {artifacts.length === 1 ? "artifact" : "artifacts"}
              </span>
              {artifacts.slice(0, 3).map((item) => {
                const ext = getFileExtension(item.name);
                return (
                  <button
                    key={item.path}
                    type="button"
                    onClick={() => void handleDownload(item)}
                    className="btn-press inline-flex max-w-[200px] items-center gap-1.5 rounded-md border border-[#e4e1d8] bg-[#f8f7f3] px-2.5 py-1 text-[11px] text-[#141310] hover:border-[#cfcbc0] hover:bg-[#f2f0ea]"
                    title={`Download ${item.path} (${formatBytes(item.size_bytes)})`}
                  >
                    <span className="font-mono-data text-[10px] font-semibold text-[#5c5950]">
                      {ext}
                    </span>
                    <span className="truncate font-mono-data">{item.name}</span>
                    <DownloadIcon className="h-3 w-3 shrink-0 text-[#5c5950]" />
                  </button>
                );
              })}
            </div>
            <button
              type="button"
              onClick={() => setInspectorPref(true)}
              className="btn-press btn-ghost px-2.5 py-1 text-[11px] font-medium text-[#141310]"
            >
              Open inspector
            </button>
          </section>
        )}

        {/* Museum-Grade Empty State: Starter Prompt Shelf + Subtle Jump Strip */}
        {turns.length === 0 && (
          <div className="animate-enter stagger-2 space-y-6 pt-1">
            <section aria-label="Starter prompts" className="space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="text-[12px] font-semibold text-[#5c5950]">
                  Starter prompts
                </h2>
                <span className="text-[12px] text-[#6f6b61]">
                  Select to populate composer
                </span>
              </div>
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                {STARTER_PROMPTS.map((starter) => {
                  const Icon = starter.icon;
                  return (
                    <button
                      key={starter.id}
                      type="button"
                      disabled={isReviewer || busy}
                      onClick={() => applyStarterPrompt(starter)}
                      className="surface-card surface-card-interactive btn-press flex items-start justify-between gap-3 px-4 py-3.5 text-left disabled:cursor-not-allowed disabled:opacity-60"
                    >
                      <div className="flex min-w-0 items-start gap-3">
                        <Icon className="mt-0.5 h-4 w-4 shrink-0 text-[#5c5950]" />
                        <div className="min-w-0 space-y-0.5">
                          <div className="text-[13px] font-medium text-[#141310]">
                            {starter.title}
                          </div>
                          <div className="line-clamp-1 text-[12px] text-[#5c5950]">
                            {starter.summary}
                          </div>
                        </div>
                      </div>
                      <span className="mt-0.5 shrink-0 font-mono-data text-[10px] text-[#6f6b61]">
                        {starter.tag}
                      </span>
                    </button>
                  );
                })}
              </div>
            </section>

            {/* Subtle Horizontal Workspace Jump Strip */}
            <nav
              aria-label="Workspace shortcuts"
              className="flex flex-wrap items-center gap-x-5 gap-y-2 border-t border-[#e4e1d8] pt-4"
            >
              <span className="text-[12px] text-[#6f6b61]">Jump to</span>
              {WORKSPACE_JUMPS.map((jump) => {
                const Icon = jump.icon;
                return (
                  <button
                    key={jump.view}
                    type="button"
                    onClick={() => onNavigate?.(jump.view)}
                    className="btn-press inline-flex items-center gap-1.5 rounded px-1.5 py-1 text-[12px] text-[#5c5950] hover:bg-[#f2f0ea] hover:text-[#141310]"
                  >
                    <Icon className="h-3.5 w-3.5" />
                    <span>{jump.label}</span>
                    <kbd className="kbd-key">{jump.shortcut}</kbd>
                  </button>
                );
              })}
            </nav>
          </div>
        )}
      </div>

      {/* Desktop Sticky Session Inspector Drawer */}
      {inspectorOpen && isWideDesktop && (
        <aside
          aria-label="Session Inspector"
          className="animate-drawer-in sticky top-[72px] w-[310px] shrink-0"
        >
          {inspectorBody}
        </aside>
      )}

      {/* Tablet / Mobile Overlay Session Inspector Drawer */}
      {inspectorOpen && !isWideDesktop && (
        <div
          className="fixed inset-0 z-40 flex justify-end"
          role="dialog"
          aria-modal="true"
          aria-label="Session Inspector"
        >
          <button
            type="button"
            aria-label="Close session inspector backdrop"
            onClick={() => setInspectorPref(false)}
            className="absolute inset-0 bg-[#141310]/20"
          />
          <aside className="animate-drawer-in relative z-10 flex h-full w-full max-w-[340px] flex-col justify-start p-4">
            {inspectorBody}
          </aside>
        </div>
      )}
    </div>
  );
}
