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
import { CitationDrawer } from "../components/CitationDrawer";
import {
  ArrowUpIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  CopyIcon,
  DownloadIcon,
  FileTextIcon,
  ImageIcon,
  KnowledgeIcon,
  LockIcon,
  MarkIcon,
  PanelRightIcon,
  PlusIcon,
  PresentationIcon,
  RefreshIcon,
  ShieldIcon,
  SparkIcon,
  StopIcon,
  TableIcon,
  TerminalIcon,
  UndoIcon,
} from "../components/Icons";
import { MarkdownRenderer } from "../components/MarkdownRenderer";
import { MemoryDrawer } from "../components/MemoryDrawer";
import { formatRunError, RunTracePanel } from "../components/RunTracePanel";
import {
  cancelTask,
  compactConversation,
  downloadArtifact,
  getConversation,
  getKbChunk,
  listArtifacts,
  listMemoryFacts,
  runWorker,
  streamAgentRun,
  streamChat,
  undoTask,
} from "../services/api";
import type {
  AppView,
  ArtifactItem,
  ChatTurn,
  CompactionResult,
  ConversationDetail,
  KbCitation,
  MemoryStatusEvent,
  Session,
  TaskMode,
  ToolCallTrace,
  WorkspaceInfo,
} from "../types/api";
import {
  deriveStageLabel,
  splitThinkingContent,
  type RunStage,
  type RunTrace,
  type TraceEventEntry,
} from "../types/trace";
import { WorkspacePage } from "./WorkspacePage";

export interface WorkbenchPageProps {
  session: Session;
  onRefreshNetwork: () => void;
  onNavigate?: (view: AppView) => void;
  workspaceInfo?: WorkspaceInfo | null;
  onWorkspaceChange?: (info: WorkspaceInfo) => void;
  prefillPrompt?: string | null;
  onConsumePrefill?: () => void;
  isActive?: boolean;
  onBusyChange?: (busy: boolean) => void;
  selectConversationRequest?: { id: string; seq: number } | null;
  newChatSignal?: number;
  onActiveConversationChange?: (id: string | null) => void;
  onConversationsChanged?: () => void;
}

interface ExtendedChatTurn extends ChatTurn {
  kbLowConfidence?: boolean;
  kbAbstentionReason?: string | null;
  kbSkippedDimMismatch?: number;
  kbSkippedModelMismatch?: number;
}

interface AttachedImage {
  id: string;
  name: string;
  sizeBytes: number;
  dataUrl: string;
  base64: string;
  isHeic: boolean;
  isPdf: boolean;
}

interface LastRunSnapshot {
  prompt: string;
  images: AttachedImage[];
  mode: TaskMode;
  agentMode: boolean;
  useKb: boolean;
  kbDepartment: string;
  attachedFolder: string | null;
}

const MODES: Array<{ value: TaskMode; label: string }> = [
  { value: "request_review", label: "Review Gate" },
  { value: "plan", label: "Plan Only" },
  { value: "sandbox_auto", label: "Sandbox Auto" },
];

const KB_DEPARTMENTS: Array<{ value: string; label: string }> = [
  { value: "", label: "All depts" },
  { value: "operations", label: "operations" },
  { value: "safety", label: "safety" },
  { value: "maintenance", label: "maintenance" },
  { value: "procurement", label: "procurement" },
  { value: "engineering", label: "engineering" },
  { value: "executive", label: "executive" },
  { value: "general", label: "general" },
];

const QUICK_ACTIONS: Array<{
  label: string;
  prompt: string;
  mode: TaskMode;
  agentMode: boolean;
  icon: typeof ShieldIcon;
}> = [
  {
    label: "PSV-401 check",
    prompt:
      "Summarize key PSV-401 pressure relief valve inspection risks, corrosion mechanisms, and recommended turnaround intervals for Unit-04.",
    mode: "request_review",
    agentMode: false,
    icon: ShieldIcon,
  },
  {
    label: "ASME shell calc",
    prompt:
      "Use Python in the sandbox to compute required shell thickness and MAWP per ASME Section VIII Div 1 for a carbon steel vessel (OD 2400 mm, P 1.8 MPa, S 138 MPa, E 0.85).",
    mode: "sandbox_auto",
    agentMode: true,
    icon: TerminalIcon,
  },
  {
    label: "Approval note",
    prompt:
      "Draft a structured engineering approval note outline for Unit-04 heat exchanger retubing, including scope, risks, downtime window, and sign-off table.",
    mode: "plan",
    agentMode: false,
    icon: FileTextIcon,
  },
];

const ACTIVE_CONV_STORAGE_KEY = "localcodex.activeConvId";

const isImageFile = (f: File) =>
  f.type.startsWith("image/") || /\.(png|jpe?g|webp|gif|bmp|heic|heif)$/i.test(f.name);
const isHeicFile = (f: File) =>
  f.type === "image/heic" || f.type === "image/heif" || /\.(heic|heif)$/i.test(f.name);
const isPdfFile = (f: File) =>
  f.type === "application/pdf" || /\.pdf$/i.test(f.name);
const isAttachableFile = (f: File) => isImageFile(f) || isPdfFile(f);
const newConversationId = () =>
  `conv-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
const formatBytes = (b: number) =>
  b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(0)} KB` : `${(b / 1048576).toFixed(1)} MB`;
const estTokPerSec = (text: string, sec?: number) =>
  !text || sec === undefined || sec <= 0.2
    ? null
    : Math.max(1, Math.round(Math.max(1, text.length / 4) / sec));

function readSavedConversationId(): string | null {
  try {
    const val = window.sessionStorage.getItem(ACTIVE_CONV_STORAGE_KEY);
    return val && val.trim().length > 0 ? val.trim() : null;
  } catch {
    return null;
  }
}

function writeSavedConversationId(id: string): void {
  try {
    window.sessionStorage.setItem(ACTIVE_CONV_STORAGE_KEY, id);
  } catch {
    /* ignore storage errors */
  }
}

function clearSavedConversationId(): void {
  try {
    window.sessionStorage.removeItem(ACTIVE_CONV_STORAGE_KEY);
  } catch {
    /* ignore storage errors */
  }
}

function formatTokShort(tokens: number): string {
  const safe = Number.isFinite(tokens) && tokens >= 0 ? tokens : 0;
  if (safe >= 1000) return `${(safe / 1000).toFixed(1)}k`;
  return String(Math.round(safe));
}

function budgetBarColor(pct: number): string {
  if (pct >= 82) return "bg-[#dc2626]";
  if (pct >= 70) return "bg-[#d97706]";
  if (pct >= 55) return "bg-[#2563eb]";
  return "bg-[#16a34a]";
}

function budgetTextColor(pct: number): string {
  if (pct >= 82) return "text-[#991b1b]";
  if (pct >= 70) return "text-[#92400e]";
  if (pct >= 55) return "text-[#1d4ed8]";
  return "text-[#166534]";
}

function formatShortTier(tier?: string): string | null {
  if (!tier || tier === "none") return null;
  if (tier.startsWith("tier1")) return "tier1";
  if (tier.startsWith("tier2")) return "tier2";
  if (tier.startsWith("tier3")) return "tier3";
  return tier;
}

function tierBadgeTone(tier?: string): "blue" | "yellow" | "red" | "neutral" {
  if (!tier) return "neutral";
  if (tier.startsWith("tier3")) return "red";
  if (tier.startsWith("tier2")) return "yellow";
  if (tier.startsWith("tier1")) return "blue";
  return "neutral";
}

let traceEventCounter = 0;
function makeTraceEvent(
  atSec: number,
  event: string,
  summary: string,
  tone: TraceEventEntry["tone"] = "neutral",
): TraceEventEntry {
  traceEventCounter += 1;
  return {
    id: `te-${Date.now()}-${traceEventCounter}`,
    atSec: Math.max(0, Number(atSec.toFixed(2))),
    event,
    summary,
    tone,
  };
}

const GENERIC_CITATION_WORDS = new Set([
  "policy",
  "document",
  "documents",
  "pdf",
  "insurance",
  "endt",
  "endorsement",
  "copy",
  "final",
  "draft",
  "file",
  "report",
  "data",
  "info",
  "note",
  "notes",
  "page",
  "pages",
  "scan",
  "scanned",
  "signed",
  "latest",
  "updated",
  "version",
  "rev",
  "with",
  "from",
  "that",
  "this",
  "for",
  "and",
  "the",
]);

function partitionKbCitations(
  citations: KbCitation[],
  answerContent: string,
): { cited: KbCitation[]; retrieved: KbCitation[] } {
  const cited: KbCitation[] = [];
  const retrieved: KbCitation[] = [];
  const lowerAnswer = (answerContent || "").toLowerCase();

  if (!lowerAnswer.trim()) {
    return { cited, retrieved: citations };
  }

  citations.forEach((cite, idx) => {
    const rawName = (cite.filename || cite.document_id || "").trim();
    const lowerName = rawName.toLowerCase();
    const stem = lowerName
      .replace(/\.[a-z0-9]{1,8}$/i, "")
      .replace(/[_\-.]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();

    const isIndexCited = lowerAnswer.includes(`[${idx + 1}]`);
    const isFilenameCited =
      lowerName.length > 0 &&
      (lowerAnswer.includes(lowerName) || lowerAnswer.includes(`[${lowerName}]`));
    const isStemCited = stem.length >= 4 && lowerAnswer.includes(stem);
    const isWordCited = stem.split(/\s+/).some((word) => {
      if (word.length < 4) return false;
      if (/^\d+$/.test(word)) return false;
      if (GENERIC_CITATION_WORDS.has(word)) return false;
      return lowerAnswer.includes(word);
    });

    if (isIndexCited || isFilenameCited || isStemCited || isWordCited) {
      cited.push(cite);
    } else {
      retrieved.push(cite);
    }
  });

  return { cited, retrieved };
}

function getArtifactIcon(name: string) {
  const lower = name.toLowerCase();
  if (lower.endsWith(".xlsx") || lower.endsWith(".csv")) return TableIcon;
  if (lower.endsWith(".pptx")) return PresentationIcon;
  if (lower.endsWith(".docx") || lower.endsWith(".pdf") || lower.endsWith(".md")) {
    return FileTextIcon;
  }
  return TerminalIcon;
}

function readAttachedImage(file: File): Promise<AttachedImage> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(`Could not read ${file.name}`));
    reader.onload = () => {
      const dataUrl = String(reader.result || "");
      const comma = dataUrl.indexOf(",");
      resolve({
        id: `${file.name}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        name: file.name || "pasted-image.png",
        sizeBytes: file.size,
        dataUrl,
        base64: comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl,
        isHeic: isHeicFile(file),
        isPdf: isPdfFile(file),
      });
    };
    reader.readAsDataURL(file);
  });
}

export function WorkbenchPage({
  session,
  onRefreshNetwork,
  onNavigate,
  workspaceInfo,
  onWorkspaceChange,
  prefillPrompt,
  onConsumePrefill,
  isActive = true,
  onBusyChange,
  selectConversationRequest,
  newChatSignal,
  onActiveConversationChange,
  onConversationsChanged,
}: WorkbenchPageProps) {
  const isReviewer = session.role === "reviewer";
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const threadEndRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const stickRef = useRef(true);
  const activeTurnIdRef = useRef<string | null>(null);
  const runStartRef = useRef<number>(0);
  const restoredConvRef = useRef(false);
  const pinnedFactsCountRef = useRef(0);
  const compactTimerRef = useRef<number | null>(null);
  const lastSelectSeqRef = useRef<number>(0);
  const lastNewChatSignalRef = useRef<number>(0);
  const citationReqSeqRef = useRef<number>(0);

  const [conversationId, setConversationId] = useState(
    () => readSavedConversationId() || newConversationId(),
  );
  const [turns, setTurns] = useState<ExtendedChatTurn[]>([]);
  const [prompt, setPrompt] = useState("");
  const [mode, setMode] = useState<TaskMode>("request_review");
  const [agentMode, setAgentMode] = useState(false);
  const [useKb, setUseKb] = useState(true);
  const [kbDepartment, setKbDepartment] = useState("");
  const [images, setImages] = useState<AttachedImage[]>([]);
  const [isDragging, setIsDragging] = useState(false);

  const [memoryOpen, setMemoryOpen] = useState(false);
  const [citationOpen, setCitationOpen] = useState(false);
  const [activeCitation, setActiveCitation] = useState<KbCitation | null>(null);
  const [citationLoading, setCitationLoading] = useState(false);
  const [citationError, setCitationError] = useState<string | null>(null);
  const [citationQuery, setCitationQuery] = useState("");
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const [workspaceInitialShowPathInput, setWorkspaceInitialShowPathInput] = useState(false);
  const [workspaceFallbackReason, setWorkspaceFallbackReason] = useState<string | null>(null);
  const [memoryRefreshSignal, setMemoryRefreshSignal] = useState(0);
  const [pinnedFactsCount, setPinnedFactsCount] = useState(0);
  const [conversationSummary, setConversationSummary] = useState("");
  const [summaryExpanded, setSummaryExpanded] = useState(false);
  const [memoryStatus, setMemoryStatus] = useState<MemoryStatusEvent | null>(null);
  const [compacting, setCompacting] = useState(false);
  const [compactFeedback, setCompactFeedback] = useState<string | null>(null);

  const [busy, setBusy] = useState(false);
  const [livePhase, setLivePhase] = useState("");
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);
  const [activeTurnId, setActiveTurnId] = useState<string | null>(null);
  const [activeModel, setActiveModel] = useState("");
  const [elapsedSec, setElapsedSec] = useState(0);

  const [tracesByTurn, setTracesByTurn] = useState<Record<string, RunTrace>>({});
  const [selectedTraceTurnId, setSelectedTraceTurnId] = useState<string | null>(null);
  const [traceOpen, setTraceOpen] = useState(false);

  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [rawTurns, setRawTurns] = useState<Record<string, boolean>>({});
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});
  const [expandedRetrieved, setExpandedRetrieved] = useState<Record<string, boolean>>({});
  const [confirmUndoTaskId, setConfirmUndoTaskId] = useState<string | null>(null);
  const [undoBusyTaskId, setUndoBusyTaskId] = useState<string | null>(null);
  const [undoneTaskIds, setUndoneTaskIds] = useState<Record<string, boolean>>({});
  const [error, setError] = useState("");
  const [lastRunSnapshot, setLastRunSnapshot] = useState<LastRunSnapshot | null>(null);

  const [artifacts, setArtifacts] = useState<ArtifactItem[]>([]);
  const [artifactsRefreshing, setArtifactsRefreshing] = useState(false);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(220, Math.max(76, el.scrollHeight))}px`;
  }, [prompt]);

  const refreshArtifacts = useCallback(async () => {
    setArtifactsRefreshing(true);
    try {
      setArtifacts((await listArtifacts(session.token)).artifacts ?? []);
    } catch {
      /* ignore */
    } finally {
      setArtifactsRefreshing(false);
    }
  }, [session.token]);

  useEffect(() => {
    void refreshArtifacts();
  }, [refreshArtifacts]);

  useEffect(() => {
    pinnedFactsCountRef.current = pinnedFactsCount;
  }, [pinnedFactsCount]);

  useEffect(() => {
    return () => {
      if (compactTimerRef.current !== null) {
        window.clearTimeout(compactTimerRef.current);
      }
    };
  }, []);

  const showCompactFeedback = useCallback((label: string) => {
    setCompactFeedback(label);
    if (compactTimerRef.current !== null) {
      window.clearTimeout(compactTimerRef.current);
    }
    compactTimerRef.current = window.setTimeout(() => {
      setCompactFeedback(null);
    }, 2400);
  }, []);

  const applyConversationDetail = useCallback(
    (detail: ConversationDetail, closeDrawer: boolean) => {
      setConversationId(detail.id);
      writeSavedConversationId(detail.id);
      const restoredTurns: ExtendedChatTurn[] = (detail.messages ?? []).map((msg, idx) => {
        const role: "user" | "assistant" = msg.role === "user" ? "user" : "assistant";
        const rawContent = typeof msg.content === "string" ? msg.content : "";
        const content =
          role === "assistant" ? splitThinkingContent(rawContent).answer : rawContent;
        return {
          id: `${role === "user" ? "u" : "a"}-saved-${detail.id}-${idx}`,
          role,
          content,
          streaming: false,
        };
      });
      setTurns(restoredTurns);
      setTracesByTurn({});
      setSelectedTraceTurnId(null);
      setTraceOpen(false);
      setConversationSummary(detail.summary || "");
      setSummaryExpanded(false);
      setMemoryStatus({
        conversation_id: detail.id,
        tokens_before: detail.approx_tokens ?? 0,
        tokens_after: detail.approx_tokens ?? 0,
        budget_tokens: detail.budget_tokens ?? 0,
        utilization_pct: detail.utilization_pct ?? 0,
        tier: detail.compaction_tier || "none",
        compacted: false,
        pinned_facts_count: pinnedFactsCountRef.current,
      });
      setError("");
      setActiveTaskId(null);
      setActiveTurnId(null);
      activeTurnIdRef.current = null;
      setActiveModel("");
      setLivePhase("");
      setConfirmUndoTaskId(null);
      setCompactFeedback(null);
      citationReqSeqRef.current += 1;
      setCitationOpen(false);
      setActiveCitation(null);
      setCitationLoading(false);
      setCitationError(null);
      setCitationQuery("");
      if (closeDrawer) setMemoryOpen(false);
      stickRef.current = true;
    },
    [],
  );

  useEffect(() => {
    let cancelled = false;
    void listMemoryFacts(session.token)
      .then((res) => {
        if (cancelled) return;
        const count = res.facts?.length ?? 0;
        setPinnedFactsCount(count);
        pinnedFactsCountRef.current = count;
      })
      .catch(() => {
        /* ignore */
      });
    return () => {
      cancelled = true;
    };
  }, [session.token]);

  useEffect(() => {
    if (restoredConvRef.current) return;
    restoredConvRef.current = true;
    if (turns.length > 0) return;
    const savedId = readSavedConversationId();
    if (!savedId) return;
    let cancelled = false;
    void getConversation(session.token, savedId)
      .then((detail) => {
        if (cancelled || !detail) return;
        if (Array.isArray(detail.messages) && detail.messages.length > 0) {
          applyConversationDetail(detail, false);
        }
      })
      .catch((err) => {
        if (cancelled) return;
        const status = (err as { status?: number })?.status;
        if (status === 404) {
          clearSavedConversationId();
        }
      });
    return () => {
      cancelled = true;
    };
  }, [session.token, turns.length, applyConversationDetail]);

  useEffect(() => {
    if (!prefillPrompt) return;
    setPrompt(prefillPrompt);
    onConsumePrefill?.();
    window.setTimeout(() => textareaRef.current?.focus(), 20);
  }, [prefillPrompt, onConsumePrefill]);

  useEffect(() => {
    onBusyChange?.(busy);
  }, [busy, onBusyChange]);

  useEffect(() => {
    onActiveConversationChange?.(conversationId || null);
  }, [conversationId, onActiveConversationChange]);

  useEffect(() => {
    if (!selectConversationRequest) return;
    if (selectConversationRequest.seq === lastSelectSeqRef.current) return;
    lastSelectSeqRef.current = selectConversationRequest.seq;
    if (busy) return;
    let cancelled = false;
    void getConversation(session.token, selectConversationRequest.id)
      .then((detail) => {
        if (cancelled || !detail) return;
        applyConversationDetail(detail, true);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(
          err instanceof Error ? err.message : "Could not load selected conversation.",
        );
      });
    return () => {
      cancelled = true;
    };
  }, [selectConversationRequest, busy, session.token, applyConversationDetail]);

  useEffect(() => {
    if (!newChatSignal || newChatSignal === lastNewChatSignalRef.current) return;
    lastNewChatSignalRef.current = newChatSignal;
    handleNewChat();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [newChatSignal]);

  useEffect(() => {
    if (!busy) return;
    const t0 = Date.now();
    setElapsedSec(0);
    const id = window.setInterval(() => setElapsedSec((Date.now() - t0) / 1000), 150);
    return () => window.clearInterval(id);
  }, [busy]);

  useEffect(() => {
    const onScroll = () => {
      stickRef.current =
        document.documentElement.scrollHeight - window.innerHeight - window.scrollY < 180;
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  const latestLen = turns.length ? turns[turns.length - 1].content.length : 0;
  useEffect(() => {
    if (!isActive) return;
    if ((busy || turns.length > 0) && stickRef.current) {
      if (busy) {
        const scrollToBottom = () => {
          window.scrollTo({
            top: document.documentElement.scrollHeight,
            behavior: "auto",
          });
        };
        requestAnimationFrame(scrollToBottom);
      } else {
        threadEndRef.current?.scrollIntoView({ behavior: "auto", block: "end" });
      }
    }
  }, [isActive, busy, turns.length, latestLen]);

  function copyText(key: string, value: string) {
    if (!value) return;
    void navigator.clipboard.writeText(value).then(() => {
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((p) => (p === key ? null : p)), 1500);
    });
  }

  async function addImageFiles(files: FileList | File[]) {
    const list = Array.from(files).filter(isAttachableFile);
    if (!list.length) return;
    setError("");
    const oversized = list.find((f) => f.size > 16 * 1024 * 1024);
    if (oversized) {
      setError(`"${oversized.name}" exceeds the 16 MB limit.`);
      return;
    }
    try {
      const converted = await Promise.all(list.map(readAttachedImage));
      if (converted.length > 0) {
        setAgentMode(true);
      }
      setImages((prev) => [...prev, ...converted].slice(0, 4));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to attach file.");
    }
  }

  function handlePaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    if (isReviewer || busy) return;
    const files = Array.from(e.clipboardData?.items || [])
      .filter(
        (item) =>
          item.kind === "file" &&
          (item.type.startsWith("image/") || item.type === "application/pdf"),
      )
      .map((item) => item.getAsFile())
      .filter((f): f is File => f !== null);
    if (files.length) {
      e.preventDefault();
      void addImageFiles(files);
    }
  }

  function patchTrace(turnId: string, updater: (prev: RunTrace) => RunTrace) {
    setTracesByTurn((prev) => {
      const current = prev[turnId];
      if (!current) return prev;
      return { ...prev, [turnId]: updater(current) };
    });
  }

  async function handleStop() {
    abortRef.current?.abort();
    const stoppedTurnId = activeTurnIdRef.current;
    if (stoppedTurnId) {
      const dur = runStartRef.current
        ? (performance.now() - runStartRef.current) / 1000
        : elapsedSec;
      patchTrace(stoppedTurnId, (prev) => {
        if (prev.stage === "stopped" || prev.stage === "done" || prev.stage === "error") {
          return prev;
        }
        return {
          ...prev,
          stage: "stopped",
          durationSec: dur,
          isThinkingOpen: false,
          events: [...prev.events, makeTraceEvent(dur, "cancelled", "stopped by user", "yellow")],
        };
      });
    }
    if (activeTaskId) {
      try {
        await cancelTask(session.token, activeTaskId);
      } catch {
        /* ignore */
      }
    }
    setLivePhase("Stopped");
    setBusy(false);
  }

  const openCitation = useCallback(
    (cite: KbCitation, queryHint?: string) => {
      const reqSeq = ++citationReqSeqRef.current;
      setActiveCitation(cite);
      setCitationQuery(queryHint ?? "");
      setCitationError(null);
      setCitationOpen(true);
      setMemoryOpen(false);
      setWorkspaceOpen(false);
      if (!window.matchMedia("(min-width: 1024px)").matches) {
        setTraceOpen(false);
      }

      if (!cite.content && !cite.snippet && cite.document_id && cite.chunk_id) {
        setCitationLoading(true);
        void getKbChunk(session.token, cite.document_id, cite.chunk_id)
          .then((fullChunk) => {
            if (citationReqSeqRef.current !== reqSeq) return;
            setActiveCitation({ ...cite, ...fullChunk });
          })
          .catch((err) => {
            if (citationReqSeqRef.current !== reqSeq) return;
            setCitationError(
              err instanceof Error ? err.message : "Could not load full chunk excerpt.",
            );
          })
          .finally(() => {
            if (citationReqSeqRef.current === reqSeq) {
              setCitationLoading(false);
            }
          });
      } else {
        setCitationLoading(false);
      }
    },
    [session.token],
  );

  function handleNewChat() {
    if (busy) void handleStop();
    clearSavedConversationId();
    setConversationId(newConversationId());
    setTurns([]);
    setTracesByTurn({});
    setSelectedTraceTurnId(null);
    setTraceOpen(false);
    citationReqSeqRef.current += 1;
    setCitationOpen(false);
    setActiveCitation(null);
    setCitationLoading(false);
    setCitationError(null);
    setCitationQuery("");
    setConversationSummary("");
    setSummaryExpanded(false);
    setMemoryStatus(null);
    setCompactFeedback(null);
    setError("");
    setActiveTaskId(null);
    setActiveTurnId(null);
    activeTurnIdRef.current = null;
    setActiveModel("");
    setLivePhase("");
    setConfirmUndoTaskId(null);
    stickRef.current = true;
    onConversationsChanged?.();
    window.setTimeout(() => textareaRef.current?.focus(), 20);
  }

  function handleSelectConversation(detail: ConversationDetail) {
    if (busy) void handleStop();
    applyConversationDetail(detail, true);
  }

  function handleDeletedConversation(id: string) {
    if (id === conversationId) {
      handleNewChat();
    } else {
      onConversationsChanged?.();
    }
  }

  function handleCompacted(result: CompactionResult) {
    setMemoryRefreshSignal((n) => n + 1);
    onConversationsChanged?.();
    if (result.id && result.id !== conversationId) {
      return;
    }
    setMemoryStatus({
      conversation_id: result.id || conversationId,
      tokens_before: result.tokens_before,
      tokens_after: result.tokens_after,
      budget_tokens: result.budget_tokens,
      utilization_pct: result.utilization_pct,
      tier: result.tier || "none",
      compacted: result.compacted,
      pinned_facts_count: pinnedFactsCountRef.current,
    });
    if (typeof result.summary === "string") {
      setConversationSummary(result.summary);
    }
    const saved = result.tokens_before - result.tokens_after;
    showCompactFeedback(
      saved > 0 ? `Saved ${formatTokShort(saved)} tok` : "Already compact",
    );
  }

  async function handleManualCompact() {
    if (isReviewer || busy || compacting || turns.length === 0) return;
    setCompacting(true);
    setError("");
    try {
      const result = await compactConversation(session.token, conversationId);
      handleCompacted(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not compact conversation.");
    } finally {
      setCompacting(false);
    }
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

  function handleRetryLastRun() {
    if (!lastRunSnapshot || isReviewer || busy) return;
    void submitTask(lastRunSnapshot);
  }

  async function submitTask(override?: LastRunSnapshot) {
    const sourcePrompt = override ? override.prompt : prompt;
    const sourceImages = override ? override.images : images;
    const sourceMode = override ? override.mode : mode;
    const sourceAgentMode = override ? override.agentMode : agentMode;
    const sourceUseKb = override ? override.useKb : useKb;
    const sourceKbDepartment = override ? override.kbDepartment : kbDepartment;
    const cleanPrompt =
      sourcePrompt.trim() ||
      (sourceImages.length > 0
        ? sourceImages.some((i) => i.isPdf)
          ? "Analyze the attached PDF document carefully."
          : "Analyze the attached image carefully."
        : "");
    if (!cleanPrompt || isReviewer || busy) return;
    const attached = [...sourceImages];
    const snapshot: LastRunSnapshot = {
      prompt: cleanPrompt,
      images: attached,
      mode: sourceMode,
      agentMode: sourceAgentMode,
      useKb: sourceUseKb,
      kbDepartment: sourceKbDepartment,
      attachedFolder: override ? override.attachedFolder : (workspaceInfo?.root ?? null),
    };
    setLastRunSnapshot(snapshot);
    const hasRawImages = attached.some((i) => !i.isPdf);
    const runAgentMode = sourceAgentMode && !hasRawImages;
    const assistantId = `a-${Date.now() + 1}`;
    const promptPreview =
      cleanPrompt.length > 140 ? `${cleanPrompt.slice(0, 140)}…` : cleanPrompt;
    const initialTrace: RunTrace = {
      turnId: assistantId,
      promptPreview,
      agentMode: runAgentMode,
      mode: sourceMode,
      stage: "routing",
      currentStep: runAgentMode ? 0 : 1,
      maxSteps: runAgentMode ? 6 : 1,
      startedAtMs: Date.now(),
      thinkingText: "",
      isThinkingOpen: false,
      toolCalls: [],
      filesWritten: [],
      events: [
        makeTraceEvent(
          0,
          "submit",
          runAgentMode ? "agent run started" : "chat stream started",
          "blue",
        ),
      ],
    };

    stickRef.current = true;
    writeSavedConversationId(conversationId);
    setError("");
    if (!override) {
      setPrompt("");
      setImages([]);
    }
    setConfirmUndoTaskId(null);
    setActiveModel("");
    setActiveTurnId(assistantId);
    activeTurnIdRef.current = assistantId;
    setTracesByTurn((prev) => ({ ...prev, [assistantId]: initialTrace }));
    setSelectedTraceTurnId(assistantId);
    if (window.matchMedia("(min-width: 1024px)").matches) {
      setTraceOpen(true);
    }
    setTurns((prev) => [
      ...prev,
      {
        id: `u-${Date.now()}`,
        role: "user",
        content: cleanPrompt,
        images: attached.map((i) => i.name),
      },
      { id: assistantId, role: "assistant", content: "", streaming: true },
    ]);
    setBusy(true);
    setLivePhase("Routing…");

    const controller = new AbortController();
    abortRef.current = controller;
    const t0 = performance.now();
    runStartRef.current = t0;
    const elapsedNow = () => (performance.now() - t0) / 1000;

    let streamedText = "";
    let selectedModel = "";
    let wroteArtifact = false;
    let toolCalls: ToolCallTrace[] = [];
    let loggedThinkingStart = false;
    let loggedFirstToken = false;
    let sawAnswer = false;
    let traceError = "";
    let traceFinalized = false;

    const onEvent = (evt: {
      task_id?: string;
      event?: string;
      event_type?: string;
      payload?: Record<string, unknown>;
    }) => {
      if (evt.task_id) {
        setActiveTaskId(evt.task_id);
        patchTrace(assistantId, (prev) =>
          prev.taskId === evt.task_id ? prev : { ...prev, taskId: evt.task_id },
        );
      }
      const payload = evt.payload ?? {};
      const name = evt.event || evt.event_type || "";
      const atSec = elapsedNow();

      if (name === "model_selected") {
        selectedModel = String(payload.model || "");
        const role = typeof payload.role === "string" ? payload.role : undefined;
        const rawVram = payload.vram_gb ?? payload.vramGb;
        const vramGb =
          typeof rawVram === "number" && Number.isFinite(rawVram) ? rawVram : undefined;
        setActiveModel(selectedModel);
        setLivePhase(selectedModel || "Loading…");
        setTurns((prev) =>
          prev.map((t) =>
            t.id === assistantId ? { ...t, model: selectedModel, taskId: evt.task_id } : t,
          ),
        );
        patchTrace(assistantId, (prev) => ({
          ...prev,
          model: selectedModel || prev.model,
          role: role ?? prev.role,
          vramGb: vramGb ?? prev.vramGb,
          stage: "planning",
          events: [
            ...prev.events,
            makeTraceEvent(
              atSec,
              "model_selected",
              `${selectedModel || "model"}${role ? ` (${role})` : ""}`,
              "blue",
            ),
          ],
        }));
      } else if (name === "model_loading") {
        const target = String(payload.model || selectedModel || "model");
        setLivePhase(`Loading ${target}…`);
        patchTrace(assistantId, (prev) => ({
          ...prev,
          stage: "loading",
          events: [...prev.events, makeTraceEvent(atSec, "model_loading", `loading ${target}`, "yellow")],
        }));
      } else if (name === "agent_step") {
        const stepNum = Number(payload.turn || 1);
        const maxTurns = Number(payload.max_turns || 6);
        setLivePhase(`Step ${stepNum}/${maxTurns}`);
        patchTrace(assistantId, (prev) => ({
          ...prev,
          currentStep: stepNum,
          maxSteps: maxTurns,
          stage: "planning",
          events: [
            ...prev.events,
            makeTraceEvent(atSec, "agent_step", `step ${stepNum}/${maxTurns}`, "blue"),
          ],
        }));
      } else if (name === "tool_call") {
        const tool = String(payload.tool || "tool");
        setLivePhase(`Tool: ${tool}`);
        toolCalls = [
          ...toolCalls,
          {
            id: `tc-${toolCalls.length + 1}`,
            tool,
            args: (payload.args as Record<string, unknown>) ?? {},
          },
        ];
        const nextTools = [...toolCalls];
        setTurns((prev) =>
          prev.map((t) => (t.id === assistantId ? { ...t, toolCalls: nextTools } : t)),
        );
        patchTrace(assistantId, (prev) => ({
          ...prev,
          stage: "tools",
          toolCalls: nextTools,
          events: [...prev.events, makeTraceEvent(atSec, "tool_call", tool, "blue")],
        }));
      } else if (name === "tool_result") {
        const tool = String(payload.tool || "");
        const ok = Boolean(payload.ok);
        const durationMs = Number(payload.duration_ms ?? 0);
        let idx = -1;
        for (let i = toolCalls.length - 1; i >= 0; i--) {
          if (toolCalls[i].tool === tool && toolCalls[i].ok === undefined) {
            idx = i;
            break;
          }
        }
        if (idx >= 0) {
          toolCalls = toolCalls.map((tc, i) =>
            i === idx
              ? {
                  ...tc,
                  ok,
                  durationMs,
                  result: payload.result,
                }
              : tc,
          );
          const nextTools = [...toolCalls];
          setTurns((prev) =>
            prev.map((t) => (t.id === assistantId ? { ...t, toolCalls: nextTools } : t)),
          );
          patchTrace(assistantId, (prev) => ({
            ...prev,
            toolCalls: nextTools,
            stage: sawAnswer ? prev.stage : "planning",
            events: [
              ...prev.events,
              makeTraceEvent(
                atSec,
                "tool_result",
                `${tool || "tool"} · ${ok ? "ok" : "err"} · ${durationMs}ms`,
                ok ? "green" : "red",
              ),
            ],
          }));
        } else {
          patchTrace(assistantId, (prev) => ({
            ...prev,
            stage: sawAnswer ? prev.stage : "planning",
            events: [
              ...prev.events,
              makeTraceEvent(
                atSec,
                "tool_result",
                `${tool || "tool"} · ${ok ? "ok" : "err"} · ${durationMs}ms`,
                ok ? "green" : "red",
              ),
            ],
          }));
        }
      } else if (name === "token_delta") {
        streamedText += String(payload.delta || "");
        const parsed = splitThinkingContent(streamedText);
        if (!sawAnswer && parsed.answer.length > 0) {
          sawAnswer = true;
        }
        const nextStage: RunStage = parsed.isThinkingOpen
          ? "thinking"
          : parsed.answer
            ? "streaming"
            : "planning";
        const newEvents: TraceEventEntry[] = [];
        if (!loggedThinkingStart && parsed.thinking.length > 0) {
          loggedThinkingStart = true;
          newEvents.push(makeTraceEvent(atSec, "thinking_start", "reasoning stream started", "blue"));
        }
        if (!loggedFirstToken && parsed.answer.length > 0) {
          loggedFirstToken = true;
          newEvents.push(makeTraceEvent(atSec, "first_token", "answer streaming", "blue"));
        }
        setLivePhase(parsed.isThinkingOpen ? "Thinking…" : selectedModel || "Streaming…");
        setTurns((prev) =>
          prev.map((t) => (t.id === assistantId ? { ...t, content: parsed.answer } : t)),
        );
        patchTrace(assistantId, (prev) => ({
          ...prev,
          firstTokenAtMs: prev.firstTokenAtMs ?? Date.now(),
          stage: nextStage,
          thinkingText: parsed.thinking,
          isThinkingOpen: parsed.isThinkingOpen,
          events: newEvents.length > 0 ? [...prev.events, ...newEvents] : prev.events,
        }));
      } else if (name === "file_written") {
        wroteArtifact = true;
        const filePath = String(payload.path || "artifact");
        setLivePhase(`Saved ${filePath}`);
        setTurns((prev) =>
          prev.map((t) => (t.id === assistantId ? { ...t, hasArtifacts: true } : t)),
        );
        patchTrace(assistantId, (prev) => ({
          ...prev,
          filesWritten: prev.filesWritten.includes(filePath)
            ? prev.filesWritten
            : [...prev.filesWritten, filePath],
          events: [...prev.events, makeTraceEvent(atSec, "file_written", filePath, "green")],
        }));
        void refreshArtifacts();
      } else if (name === "memory_status") {
        const memEvent: MemoryStatusEvent = {
          conversation_id: String(payload.conversation_id || conversationId),
          tokens_before: Number(payload.tokens_before ?? 0),
          tokens_after: Number(payload.tokens_after ?? 0),
          budget_tokens: Number(payload.budget_tokens ?? 0),
          utilization_pct: Number(payload.utilization_pct ?? 0),
          tier: String(payload.tier || "none"),
          compacted: Boolean(payload.compacted),
          pinned_facts_count: Number(
            payload.pinned_facts_count ?? pinnedFactsCountRef.current,
          ),
        };
        setMemoryStatus(memEvent);
        setPinnedFactsCount(memEvent.pinned_facts_count);
        pinnedFactsCountRef.current = memEvent.pinned_facts_count;
        const pctRound = Math.round(memEvent.utilization_pct);
        const memSummary = memEvent.compacted
          ? `compacted (${memEvent.tier}) · ${formatTokShort(memEvent.tokens_after)}/${formatTokShort(memEvent.budget_tokens)} tok`
          : `${formatTokShort(memEvent.tokens_after)}/${formatTokShort(memEvent.budget_tokens)} tok (${pctRound}%) · ${memEvent.pinned_facts_count} ${memEvent.pinned_facts_count === 1 ? "fact" : "facts"}`;
        patchTrace(assistantId, (prev) => ({
          ...prev,
          memory: memEvent,
          events: [
            ...prev.events,
            makeTraceEvent(
              atSec,
              "memory_status",
              memSummary,
              memEvent.compacted
                ? "yellow"
                : memEvent.utilization_pct >= 82
                  ? "red"
                  : memEvent.utilization_pct >= 70
                    ? "yellow"
                    : "green",
            ),
          ],
        }));
      } else if (name === "kb_citations") {
        const citations = Array.isArray(payload.citations)
          ? (payload.citations as KbCitation[])
          : [];
        const searchMode =
          typeof payload.search_mode === "string" ? payload.search_mode : undefined;
        const lowConfidence = Boolean(payload.low_confidence);
        const abstentionReason =
          typeof payload.abstention_reason === "string" && payload.abstention_reason.trim()
            ? payload.abstention_reason.trim()
            : null;
        const skippedDimMismatch =
          typeof payload.skipped_dim_mismatch === "number" &&
          Number.isFinite(payload.skipped_dim_mismatch)
            ? payload.skipped_dim_mismatch
            : 0;
        const skippedModelMismatch =
          typeof payload.skipped_model_mismatch === "number" &&
          Number.isFinite(payload.skipped_model_mismatch)
            ? payload.skipped_model_mismatch
            : 0;
        const hasWarning =
          lowConfidence || skippedDimMismatch > 0 || skippedModelMismatch > 0;
        const warningParts: string[] = [];
        if (lowConfidence) warningParts.push("low confidence");
        if (skippedModelMismatch > 0) {
          warningParts.push(`${skippedModelMismatch} model mismatch`);
        }
        if (skippedDimMismatch > 0) {
          warningParts.push(`${skippedDimMismatch} dim mismatch`);
        }
        setTurns((prev) =>
          prev.map((t) =>
            t.id === assistantId
              ? {
                  ...t,
                  kbCitations: citations,
                  kbSearchMode: searchMode,
                  kbLowConfidence: lowConfidence,
                  kbAbstentionReason: abstentionReason,
                  kbSkippedDimMismatch: skippedDimMismatch,
                  kbSkippedModelMismatch: skippedModelMismatch,
                }
              : t,
          ),
        );
        patchTrace(assistantId, (prev) => ({
          ...prev,
          kbCitations: citations,
          kbSearchMode: searchMode,
          events: [
            ...prev.events,
            makeTraceEvent(
              atSec,
              "kb_citations",
              `${citations.length} hits${searchMode ? ` · ${searchMode}` : ""}${
                warningParts.length > 0 ? ` · ${warningParts.join(", ")}` : ""
              }`,
              hasWarning ? "yellow" : citations.length > 0 ? "green" : "neutral",
            ),
          ],
        }));
      } else if (name === "egress_snapshot") {
        const egress = {
          external_calls: Number(payload.external_calls ?? 0),
          allowed_local_calls: Number(payload.allowed_local_calls ?? 0),
          blocked_attempts: Number(payload.blocked_attempts ?? 0),
        };
        patchTrace(assistantId, (prev) => ({
          ...prev,
          egress,
          events: [
            ...prev.events,
            makeTraceEvent(
              atSec,
              "egress_snapshot",
              `${egress.external_calls} ext · ${egress.allowed_local_calls} local`,
              egress.external_calls > 0 || egress.blocked_attempts > 0 ? "yellow" : "green",
            ),
          ],
        }));
      } else if (name === "model_error") {
        const msg = String(payload.error || "Local model error");
        const formattedErr = formatRunError(msg);
        traceError = msg;
        setError(msg);
        patchTrace(assistantId, (prev) => ({
          ...prev,
          stage: "error",
          error: msg,
          isThinkingOpen: false,
          events: [
            ...prev.events,
            makeTraceEvent(atSec, "model_error", formattedErr.title, "red"),
          ],
        }));
      } else if (name === "task_completed") {
        traceFinalized = true;
        const now = Date.now();
        const dur = atSec;
        const cancelled = Boolean(payload.cancelled);
        const completedError =
          typeof payload.error === "string" && payload.error.trim()
            ? payload.error.trim()
            : "";
        const completedFailed = Boolean(payload.failed) || Boolean(completedError);
        const effectiveError =
          !cancelled && (traceError || completedError || completedFailed)
            ? traceError || completedError || "The task ended with an error."
            : "";
        if (effectiveError) {
          traceError = effectiveError;
          setError(effectiveError);
        }
        const tokensOut =
          typeof payload.tokens_out === "number" && Number.isFinite(payload.tokens_out)
            ? payload.tokens_out
            : undefined;
        const loadDurationNs =
          typeof payload.load_duration_ns === "number" &&
          Number.isFinite(payload.load_duration_ns)
            ? payload.load_duration_ns
            : undefined;
        const promptEvalNs =
          typeof payload.prompt_eval_duration_ns === "number" &&
          Number.isFinite(payload.prompt_eval_duration_ns)
            ? payload.prompt_eval_duration_ns
            : undefined;
        const evalDurationNs =
          typeof payload.eval_duration_ns === "number" &&
          Number.isFinite(payload.eval_duration_ns)
            ? payload.eval_duration_ns
            : undefined;
        const loadDurationMs =
          loadDurationNs !== undefined ? Math.round(loadDurationNs / 1e6) : undefined;
        const promptEvalMs =
          promptEvalNs !== undefined ? Math.round(promptEvalNs / 1e6) : undefined;
        const evalDurationMs =
          evalDurationNs !== undefined ? Math.round(evalDurationNs / 1e6) : undefined;
        const finalStage: RunStage = cancelled ? "stopped" : effectiveError ? "error" : "done";
        setTurns((prev) =>
          prev.map((t) =>
            t.id === assistantId
              ? { ...t, streaming: false, durationSec: dur, hasArtifacts: wroteArtifact }
              : t,
          ),
        );
        patchTrace(assistantId, (prev) => {
          const alreadyStopped = prev.stage === "stopped" && cancelled;
          const resolvedTokensOut = tokensOut ?? prev.tokensOut;
          let decodeTokPerSec: number | undefined;
          if (
            evalDurationNs !== undefined &&
            evalDurationNs > 0 &&
            resolvedTokensOut !== undefined &&
            resolvedTokensOut > 0
          ) {
            decodeTokPerSec = Math.round(resolvedTokensOut / (evalDurationNs / 1e9));
          } else if (
            prev.firstTokenAtMs !== undefined &&
            now - prev.firstTokenAtMs > 50 &&
            resolvedTokensOut !== undefined &&
            resolvedTokensOut > 0
          ) {
            decodeTokPerSec = Math.round(
              resolvedTokensOut / ((now - prev.firstTokenAtMs) / 1000),
            );
          }
          const summaryParts = [`done · ${dur.toFixed(1)}s`];
          if (resolvedTokensOut !== undefined) summaryParts.push(`${resolvedTokensOut} tok`);
          if (decodeTokPerSec !== undefined) summaryParts.push(`${decodeTokPerSec} tok/s`);
          if (loadDurationMs !== undefined && loadDurationMs > 100) {
            summaryParts.push(`load ${loadDurationMs}ms`);
          }
          const nextEvents = alreadyStopped
            ? prev.events
            : [
                ...prev.events,
                makeTraceEvent(
                  dur,
                  "task_completed",
                  cancelled
                    ? "cancelled"
                    : effectiveError
                      ? "completed with error"
                      : summaryParts.join(" · "),
                  cancelled ? "yellow" : effectiveError ? "red" : "green",
                ),
              ];
          return {
            ...prev,
            stage: finalStage,
            error: effectiveError || prev.error,
            durationSec: dur,
            loadDurationMs: loadDurationMs ?? prev.loadDurationMs,
            promptEvalMs: promptEvalMs ?? prev.promptEvalMs,
            evalDurationMs: evalDurationMs ?? prev.evalDurationMs,
            decodeTokPerSec: decodeTokPerSec ?? prev.decodeTokPerSec,
            tokensOut: resolvedTokensOut,
            isThinkingOpen: false,
            events: nextEvents,
          };
        });
        void refreshArtifacts();
        setMemoryRefreshSignal((n) => n + 1);
        onConversationsChanged?.();
        onRefreshNetwork();
        if (!cancelled) {
          void getConversation(session.token, conversationId)
            .then((detail) => {
              const updatedMem: MemoryStatusEvent = {
                conversation_id: detail.id,
                tokens_before: detail.approx_tokens,
                tokens_after: detail.approx_tokens,
                budget_tokens: detail.budget_tokens,
                utilization_pct: detail.utilization_pct,
                tier: detail.compaction_tier,
                compacted: detail.compaction_tier !== "none",
                pinned_facts_count: pinnedFactsCount,
              };
              setMemoryStatus(updatedMem);
              setConversationSummary(detail.summary || "");
              patchTrace(assistantId, (prev) => ({
                ...prev,
                memory: {
                  ...updatedMem,
                  pinned_facts_count: prev.memory?.pinned_facts_count ?? pinnedFactsCount,
                },
              }));
            })
            .catch(() => {
              /* ignore if transient */
            });
        }
      }
    };

    try {
      let finalPrompt = cleanPrompt;
      const pdfAttachments = attached.filter((a) => a.isPdf);
      if (pdfAttachments.length > 0) {
        setLivePhase("Reading PDF…");
        const pdfSections: string[] = [];
        for (const pdf of pdfAttachments) {
          const ocrRes = await runWorker(session.token, {
            worker: "ocr",
            action: "inspect_pdf",
            args: {
              pdf_b64: pdf.base64,
              filename: pdf.name,
              task: "Extract all text accurately",
              max_pages: 10,
              dpi: 150,
            },
          });
          const payload = (ocrRes.result ?? {}) as {
            text?: string;
            pages?: Array<{ page?: number; page_num?: number; text?: string }>;
          };
          const extracted =
            typeof payload.text === "string" && payload.text.trim()
              ? payload.text.trim()
              : Array.isArray(payload.pages)
                ? payload.pages
                    .map((p, idx) => {
                      const pNo = p.page ?? p.page_num ?? idx + 1;
                      const body = String(p.text || "").trim();
                      return body ? `## Page ${pNo}\n${body}` : "";
                    })
                    .filter(Boolean)
                    .join("\n\n")
                : "";
          pdfSections.push(
            extracted
              ? `[Attached PDF: ${pdf.name}]\n${extracted}`
              : `[Attached PDF: ${pdf.name} — no text could be extracted]`,
          );
        }
        finalPrompt = `${cleanPrompt}\n\n${pdfSections.join("\n\n")}`;
        setLivePhase("Routing…");
      }

      const imagePayloads = attached.filter((i) => !i.isPdf).map((i) => i.base64);
      if (runAgentMode) {
        await streamAgentRun(
          session.token,
          {
            prompt: finalPrompt,
            mode: sourceMode,
            conversation_id: conversationId,
            use_kb: sourceUseKb,
            kb_department: sourceUseKb && sourceKbDepartment ? sourceKbDepartment : undefined,
          },
          onEvent,
          controller.signal,
        );
      } else {
        await streamChat(
          session.token,
          {
            prompt: finalPrompt,
            conversation_id: conversationId,
            images: imagePayloads,
            has_image_or_pdf: attached.length > 0,
            use_kb: sourceUseKb,
            kb_department: sourceUseKb && sourceKbDepartment ? sourceKbDepartment : undefined,
          },
          onEvent,
          controller.signal,
        );
      }
    } catch (err) {
      const dur = elapsedNow();
      const isAbort = (err as { name?: string }).name === "AbortError";
      if (!isAbort) {
        const msg = err instanceof Error ? err.message : "Streaming request failed.";
        const formattedErr = formatRunError(msg);
        setError(msg);
        if (!traceFinalized) {
          traceFinalized = true;
          patchTrace(assistantId, (prev) => ({
            ...prev,
            stage: "error",
            error: msg,
            durationSec: dur,
            isThinkingOpen: false,
            events: [...prev.events, makeTraceEvent(dur, "error", formattedErr.title, "red")],
          }));
        }
      } else if (!traceFinalized) {
        traceFinalized = true;
        patchTrace(assistantId, (prev) => {
          if (prev.stage === "stopped" || prev.stage === "done" || prev.stage === "error") {
            return prev;
          }
          return {
            ...prev,
            stage: "stopped",
            durationSec: dur,
            isThinkingOpen: false,
            events: [...prev.events, makeTraceEvent(dur, "cancelled", "stream aborted", "yellow")],
          };
        });
      }
      setTurns((prev) =>
        prev.map((t) => (t.id === assistantId ? { ...t, streaming: false } : t)),
      );
    } finally {
      setBusy(false);
      setLivePhase("");
      setActiveTaskId(null);
      setActiveTurnId(null);
      activeTurnIdRef.current = null;
      abortRef.current = null;
    }
  }

  function onDragOver(e: DragEvent<HTMLFormElement>) {
    if (isReviewer || busy) return;
    e.preventDefault();
    if (!isDragging) setIsDragging(true);
  }

  function onDrop(e: DragEvent<HTMLFormElement>) {
    if (isReviewer || busy) return;
    e.preventDefault();
    setIsDragging(false);
    if (e.dataTransfer?.files?.length) void addImageFiles(e.dataTransfer.files);
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      void submitTask();
    }
  }

  useEffect(() => {
    if (!isActive || !workspaceOpen) return;
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") {
        setWorkspaceOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isActive, workspaceOpen]);

  const workspaceHasRoot = Boolean(workspaceInfo?.root);
  const lastWorkspaceRootRef = useRef<string | null>(null);
  useEffect(() => {
    const nextRoot = workspaceInfo?.root ?? null;
    if (nextRoot && nextRoot !== lastWorkspaceRootRef.current) {
      setAgentMode(true);
    }
    lastWorkspaceRootRef.current = nextRoot;
  }, [workspaceInfo?.root]);
  const workspaceDisplayName =
    workspaceInfo?.name ||
    (workspaceInfo?.root
      ? workspaceInfo.root.split(/[/\\]/).filter(Boolean).pop() || workspaceInfo.root
      : null);

  function handleOpenFolderClick() {
    setWorkspaceInitialShowPathInput(false);
    setWorkspaceFallbackReason(null);
    const next = !workspaceOpen;
    setWorkspaceOpen(next);
    if (next) {
      setCitationOpen(false);
      setMemoryOpen(false);
    }
  }

  async function handleDownload(item: ArtifactItem) {
    try {
      await downloadArtifact(session.token, item.path, item.name);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Download failed.");
    }
  }

  const selectedTrace = selectedTraceTurnId ? tracesByTurn[selectedTraceTurnId] ?? null : null;
  const activeTrace = activeTurnId ? tracesByTurn[activeTurnId] ?? null : null;
  const isSelectedRunning = Boolean(
    busy && selectedTraceTurnId && selectedTraceTurnId === activeTurnId,
  );
  const showTracePanel = Boolean(traceOpen && selectedTrace);
  const latestTraceTurnId =
    [...turns].reverse().find((t) => t.role === "assistant" && tracesByTurn[t.id])?.id ?? null;
  const headerToolCount =
    (busy && activeTrace ? activeTrace.toolCalls.length : selectedTrace?.toolCalls.length) ?? 0;
  const liveHeaderLabel = activeTrace
    ? activeModel
      ? `${activeModel} · ${deriveStageLabel(activeTrace.stage)}`
      : deriveStageLabel(activeTrace.stage)
    : livePhase || "running";

  return (
    <div
      className={`animate-enter mx-auto transition-[max-width] duration-200 ${
        showTracePanel ? "max-w-full" : "max-w-[860px]"
      }`}
    >
      <div
        className={
          showTracePanel
            ? "grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_350px] lg:items-start"
            : ""
        }
      >
        <div
          className={`min-w-0 space-y-5 ${
            turns.length > 0 ? "flex min-h-[calc(100dvh-100px)] flex-col" : ""
          }`}
        >
      {/* Compact Header */}
      <header className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <h1 className="text-[20px] font-semibold tracking-[-0.025em] text-[#09090b]">
            Workbench
          </h1>
          {busy && (
            <span className="font-mono-data animate-shimmer inline-flex items-center gap-1.5 rounded-full border border-[#bfdbfe] bg-[#eff6ff] px-2.5 py-0.5 text-[11px] font-medium tabular-nums text-[#1d4ed8]">
              <span
                aria-hidden="true"
                className="h-1.5 w-1.5 rounded-full bg-[#2563eb] animate-soft-pulse"
              />
              <span className="truncate max-w-[240px]">{liveHeaderLabel}</span>
              <span className="text-[#1d4ed8]/60">·</span>
              <span>{elapsedSec.toFixed(1)}s</span>
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            onClick={() => {
              const next = !memoryOpen;
              setMemoryOpen(next);
              if (next) {
                setCitationOpen(false);
                setWorkspaceOpen(false);
              }
            }}
            aria-pressed={memoryOpen}
            className={`btn-press inline-flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-[12px] font-medium transition-colors ${
              memoryOpen
                ? "border-[#09090b] bg-[#09090b] text-white"
                : "border-[#e4e4e7] bg-white text-[#27272a] hover:bg-[#f1f1f3]"
            }`}
          >
            <KnowledgeIcon className="h-3.5 w-3.5" />
            <span>Memory</span>
            {pinnedFactsCount > 0 && (
              <span
                className={`font-mono-data rounded-full px-1.5 py-[1px] text-[10px] tabular-nums ${
                  memoryOpen
                    ? "bg-white/20 text-white"
                    : "bg-[#f4f4f5] text-[#52525b]"
                }`}
              >
                {pinnedFactsCount}
              </span>
            )}
          </button>
          {(turns.length > 0 || busy) && (
            <>
              <button
                type="button"
                onClick={() => {
                  if (!selectedTrace && latestTraceTurnId) {
                    setSelectedTraceTurnId(latestTraceTurnId);
                  }
                  setTraceOpen((v) => !v);
                }}
                aria-pressed={showTracePanel}
                className={`btn-press inline-flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-[12px] font-medium transition-colors ${
                  showTracePanel
                    ? "border-[#09090b] bg-[#09090b] text-white"
                    : "border-[#e4e4e7] bg-white text-[#27272a] hover:bg-[#f1f1f3]"
                }`}
              >
                <PanelRightIcon className="h-3.5 w-3.5" />
                <span>{showTracePanel ? "Hide trace" : "Trace"}</span>
                {headerToolCount > 0 && (
                  <span
                    className={`font-mono-data rounded-full px-1.5 py-[1px] text-[10px] tabular-nums ${
                      showTracePanel
                        ? "bg-white/20 text-white"
                        : "bg-[#f4f4f5] text-[#52525b]"
                    }`}
                  >
                    {headerToolCount}
                  </span>
                )}
              </button>
              {turns.length > 0 && (
                <button
                  type="button"
                  onClick={handleNewChat}
                  className="btn-press btn-secondary inline-flex h-8 items-center gap-1.5 rounded-md border-[#e4e4e7] bg-white px-2.5 text-[12px] font-medium text-[#27272a] hover:bg-[#f1f1f3]"
                >
                  <PlusIcon className="h-3.5 w-3.5" />
                  <span>New chat</span>
                </button>
              )}
            </>
          )}
        </div>
      </header>

      {/* Context Budget Pill Bar */}
      {(memoryStatus || turns.length > 0) &&
        (() => {
          const tokens = memoryStatus?.tokens_after ?? 0;
          const budget = memoryStatus?.budget_tokens ?? 0;
          const pctRaw = memoryStatus?.utilization_pct ?? 0;
          const pctClamped = Math.max(0, Math.min(100, pctRaw));
          const pctLabel = Math.round(pctRaw);
          const shortTier = formatShortTier(memoryStatus?.tier);
          return (
            <div
              aria-label="Context token budget"
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#e4e4e7] bg-[#fafafa] px-3 py-1.5 text-[11.5px]"
            >
              <div className="flex min-w-0 flex-wrap items-center gap-2.5">
                <div
                  aria-hidden="true"
                  className="h-[5px] w-24 overflow-hidden rounded-full bg-[#e4e4e7]"
                >
                  <div
                    className={`h-full rounded-full transition-all duration-300 ${budgetBarColor(pctRaw)}`}
                    style={{
                      width: `${memoryStatus ? Math.max(tokens > 0 ? 3 : 0, pctClamped) : 0}%`,
                    }}
                  />
                </div>
                {memoryStatus && budget > 0 ? (
                  <span
                    className={`font-mono-data tabular-nums font-medium ${budgetTextColor(pctRaw)}`}
                  >
                    {formatTokShort(tokens)} / {formatTokShort(budget)} tok ({pctLabel}%)
                  </span>
                ) : (
                  <span className="font-mono-data text-[#71717a]">
                    Context budget ready
                  </span>
                )}
                {shortTier && (
                  <Badge tone={tierBadgeTone(memoryStatus?.tier)} size="sm">
                    <span className="font-mono-data">{shortTier}</span>
                  </Badge>
                )}
                {compactFeedback && (
                  <span className="font-mono-data text-[10.5px] text-[#166534]">
                    {compactFeedback}
                  </span>
                )}
              </div>

              <button
                type="button"
                disabled={isReviewer || busy || compacting || turns.length === 0}
                onClick={() => void handleManualCompact()}
                title="Compact conversation context"
                className="btn-press inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-[#e4e4e7] bg-white px-2 text-[11px] font-medium text-[#27272a] hover:bg-[#f1f1f3] disabled:cursor-not-allowed disabled:opacity-45"
              >
                <RefreshIcon
                  className={`h-3 w-3 ${compacting ? "animate-soft-pulse" : ""}`}
                />
                <span>{compacting ? "Compacting…" : "Compact"}</span>
              </button>
            </div>
          );
        })()}

      {isReviewer && (
        <div className="flex items-center gap-2 rounded-md border border-[#fde68a] bg-[#fffbeb] px-3.5 py-2 text-[12.5px] text-[#92400e]">
          <LockIcon className="h-3.5 w-3.5 shrink-0" />
          <span>Reviewer role is read-only. You can view responses and download artifacts.</span>
        </div>
      )}

      {error &&
        (() => {
          const formattedErr = formatRunError(error);
          return (
            <div
              role="alert"
              className="rounded-md border border-[#fecaca] bg-[#fef2f2] px-3.5 py-2.5 text-[12.5px] text-[#991b1b] space-y-2"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="font-semibold leading-snug">{formattedErr.title}</div>
                  <p className="mt-0.5 text-[12px] leading-snug text-[#991b1b]/90">
                    {formattedErr.summary}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  {lastRunSnapshot && !busy && !isReviewer && (
                    <button
                      type="button"
                      onClick={handleRetryLastRun}
                      className="btn-press inline-flex items-center gap-1 rounded-md border border-[#fecaca] bg-white px-2.5 py-1 text-[11.5px] font-medium text-[#991b1b] hover:bg-[#fee2e2]"
                    >
                      <RefreshIcon className="h-3 w-3" />
                      <span>Retry</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setError("")}
                    aria-label="Dismiss error"
                    className="btn-press shrink-0 rounded p-0.5 text-[#991b1b] hover:bg-[#fecaca]/60"
                  >
                    <CloseIcon className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
              {formattedErr.details && (
                <details className="rounded border border-[#fecaca]/80 bg-white/75">
                  <summary className="cursor-pointer select-none px-2.5 py-1 text-[11px] font-medium text-[#991b1b]/90 hover:text-[#991b1b]">
                    Technical details
                  </summary>
                  <div className="border-t border-[#fecaca]/60 px-2.5 py-2 space-y-1.5">
                    <div className="flex justify-end">
                      <button
                        type="button"
                        onClick={() => copyText("top-error-details", formattedErr.details!)}
                        className="btn-press inline-flex items-center gap-1 rounded border border-[#fecaca] bg-white px-2 py-0.5 text-[10.5px] font-medium text-[#991b1b] hover:bg-[#fef2f2]"
                      >
                        {copiedKey === "top-error-details" ? (
                          <>
                            <CheckIcon className="h-3 w-3 text-[#166534]" />
                            <span className="text-[#166534]">Copied</span>
                          </>
                        ) : (
                          <>
                            <CopyIcon className="h-3 w-3" />
                            <span>Copy</span>
                          </>
                        )}
                      </button>
                    </div>
                    <pre className="font-mono-data max-h-[160px] overflow-y-auto whitespace-pre-wrap break-all text-[10.5px] leading-relaxed text-[#7f1d1d]">
                      {formattedErr.details}
                    </pre>
                  </div>
                </details>
              )}
            </div>
          );
        })()}

      {/* Sleek Empty State (ZERO filler prose) */}
      {turns.length === 0 && (
        <div className="flex flex-col items-center justify-center py-10">
          <div className="mb-5 flex h-10 w-10 items-center justify-center rounded-xl bg-[#09090b] text-white shadow-[0_8px_22px_rgba(9,9,11,0.16)]">
            <MarkIcon className="h-5 w-5" />
          </div>

          <div className="flex flex-wrap items-center justify-center gap-2">
            {QUICK_ACTIONS.map((q) => {
              const Icon = q.icon;
              return (
                <button
                  key={q.label}
                  type="button"
                  disabled={isReviewer || busy}
                  onClick={() => {
                    setPrompt(q.prompt);
                    setMode(q.mode);
                    setAgentMode(q.agentMode);
                    window.setTimeout(() => textareaRef.current?.focus(), 20);
                  }}
                  className="btn-press surface-card inline-flex items-center gap-2 rounded-full border border-[#e4e4e7] bg-white px-3.5 py-1.5 text-[12.5px] font-medium text-[#09090b] shadow-[0_1px_2px_rgba(9,9,11,0.04)] hover:border-[#d4d4d8] hover:bg-[#fafafa] disabled:opacity-50"
                >
                  <Icon className="h-3.5 w-3.5 text-[#52525b]" />
                  <span>{q.label}</span>
                </button>
              );
            })}
          </div>

          <div className="mt-4 flex items-center gap-2 text-[11px] text-[#71717a]">
            <span className="inline-flex items-center gap-1">
              <kbd className="kbd-key">⌘</kbd>
              <kbd className="kbd-key">K</kbd>
              <span>palette</span>
            </span>
            <span aria-hidden="true" className="text-[#d4d4d8]">
              ·
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className="kbd-key">⌘</kbd>
              <kbd className="kbd-key">↵</kbd>
              <span>run</span>
            </span>
          </div>
        </div>
      )}

      {/* Compacted Checkpoint Summary Banner */}
      {conversationSummary.trim().length > 0 && (
        <div className="overflow-hidden rounded-lg border border-[#e4e4e7] bg-[#fafafa]">
          <button
            type="button"
            onClick={() => setSummaryExpanded((v) => !v)}
            aria-expanded={summaryExpanded}
            className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-[12px] font-medium text-[#27272a] hover:bg-[#f1f1f3] transition-colors"
          >
            <span className="flex items-center gap-1.5">
              {summaryExpanded ? (
                <ChevronDownIcon className="h-3.5 w-3.5 text-[#71717a]" />
              ) : (
                <ChevronRightIcon className="h-3.5 w-3.5 text-[#71717a]" />
              )}
              <span>Compacted checkpoint</span>
            </span>
            <Badge tone="neutral" size="sm">
              <span className="font-mono-data">in context</span>
            </Badge>
          </button>
          {summaryExpanded && (
            <div className="border-t border-[#e4e4e7] bg-white px-3.5 py-2.5 text-[12px] leading-relaxed text-[#27272a] whitespace-pre-wrap">
              {conversationSummary}
            </div>
          )}
        </div>
      )}

      {/* Conversation Thread */}
      {turns.length > 0 && (
        <section className="space-y-2.5" aria-label="Conversation">
          {turns.map((turn, turnIdx) => {
            if (turn.role === "user") {
              return (
                <div
                  key={turn.id}
                  className="ml-auto max-w-[82%] rounded-xl border border-[#e4e4e7]/80 bg-[#ededf0] px-3 py-1.5 text-[13px] leading-snug text-[#09090b]"
                >
                  {turn.images && turn.images.length > 0 && (
                    <div className="mb-1.5 flex flex-wrap gap-1.5">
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
            const turnTrace = tracesByTurn[turn.id];
            const isTraceSelected = traceOpen && selectedTraceTurnId === turn.id;
            const tokSec = turn.streaming
              ? null
              : (turnTrace?.decodeTokPerSec ?? estTokPerSec(turn.content, turn.durationSec));
            const canUndo = Boolean(
              turn.hasArtifacts && turn.taskId && !turn.streaming && !isReviewer,
            );
            const isUndone = turn.taskId ? Boolean(undoneTaskIds[turn.taskId]) : false;
            const isConfirming =
              turn.taskId !== undefined && confirmUndoTaskId === turn.taskId;
            const isUndoBusy = turn.taskId !== undefined && undoBusyTaskId === turn.taskId;
            const maxToolMs = (turn.toolCalls ?? []).reduce(
              (m, t) => Math.max(m, t.durationMs ?? 0),
              1,
            );
            let precedingUserPrompt = "";
            for (let i = turnIdx - 1; i >= 0; i--) {
              if (turns[i].role === "user") {
                precedingUserPrompt = turns[i].content;
                break;
              }
            }

            return (
              <article
                key={turn.id}
                className="surface-card overflow-hidden rounded-xl border border-[#e4e4e7] bg-white shadow-[0_1px_3px_rgba(9,9,11,0.03)]"
              >
                {/* Slim response header */}
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#e4e4e7] bg-[#fafafa] px-3.5 py-2">
                  <div className="flex flex-wrap items-center gap-2 text-[11.5px] text-[#52525b]">
                    {turn.model && (
                      <span className="font-mono-data font-medium text-[#09090b]">
                        {turn.model}
                      </span>
                    )}
                    {turn.streaming && (
                      <span className="animate-shimmer font-mono-data inline-flex items-center gap-1 rounded border border-[#bfdbfe] bg-[#eff6ff] px-1.5 py-[1px] text-[10px] font-medium text-[#1d4ed8]">
                        {turnTrace ? deriveStageLabel(turnTrace.stage) : livePhase || "live"}
                      </span>
                    )}
                    <span className="font-mono-data tabular-nums">
                      {turn.streaming
                        ? `${elapsedSec.toFixed(1)}s`
                        : turn.durationSec !== undefined
                          ? `${turn.durationSec.toFixed(1)}s`
                          : ""}
                    </span>
                    {tokSec !== null && (
                      <span className="font-mono-data tabular-nums text-[#71717a]">
                        ~{tokSec} tok/s
                      </span>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {turnTrace && (
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedTraceTurnId(turn.id);
                          setTraceOpen(true);
                        }}
                        aria-pressed={isTraceSelected}
                        className={`btn-press inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors ${
                          isTraceSelected
                            ? "border-[#bfdbfe] bg-[#eff6ff] text-[#1d4ed8]"
                            : "border-[#e4e4e7] bg-white text-[#52525b] hover:bg-[#f1f1f3] hover:text-[#09090b]"
                        }`}
                      >
                        <PanelRightIcon className="h-3 w-3" />
                        <span>Trace</span>
                      </button>
                    )}
                    <div className="inline-flex rounded-md border border-[#e4e4e7] bg-[#f4f4f5] p-0.5">
                      <button
                        type="button"
                        onClick={() => setRawTurns((p) => ({ ...p, [turn.id]: false }))}
                        className={`rounded px-2 py-0.5 text-[11px] font-medium ${
                          !showRaw
                            ? "bg-white text-[#09090b] shadow-[0_1px_1px_rgba(9,9,11,0.06)]"
                            : "text-[#52525b] hover:text-[#09090b]"
                        }`}
                      >
                        Preview
                      </button>
                      <button
                        type="button"
                        onClick={() => setRawTurns((p) => ({ ...p, [turn.id]: true }))}
                        className={`rounded px-2 py-0.5 text-[11px] font-medium ${
                          showRaw
                            ? "bg-white text-[#09090b] shadow-[0_1px_1px_rgba(9,9,11,0.06)]"
                            : "text-[#52525b] hover:text-[#09090b]"
                        }`}
                      >
                        Raw
                      </button>
                    </div>

                    {canUndo &&
                      turn.taskId &&
                      (isUndone ? (
                        <Badge tone="neutral">Reverted</Badge>
                      ) : isConfirming ? (
                        <div className="inline-flex items-center gap-1">
                          <button
                            type="button"
                            disabled={isUndoBusy}
                            onClick={() => void handleConfirmUndo(turn.taskId!)}
                            className="btn-press inline-flex items-center gap-1 rounded-md border border-[#fecaca] bg-[#fef2f2] px-2 py-0.5 text-[11px] font-medium text-[#991b1b]"
                          >
                            <UndoIcon className="h-3 w-3" />
                            <span>{isUndoBusy ? "Undoing…" : "Confirm"}</span>
                          </button>
                          <button
                            type="button"
                            disabled={isUndoBusy}
                            onClick={() => setConfirmUndoTaskId(null)}
                            className="btn-press btn-ghost rounded-md px-1.5 py-0.5 text-[11px] text-[#52525b]"
                          >
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmUndoTaskId(turn.taskId!)}
                          className="btn-press btn-secondary inline-flex items-center gap-1 rounded-md border-[#e4e4e7] bg-white px-2 py-0.5 text-[11px] font-medium text-[#991b1b] hover:bg-[#fef2f2]"
                        >
                          <UndoIcon className="h-3 w-3" />
                          <span>Undo</span>
                        </button>
                      ))}

                    <button
                      type="button"
                      disabled={!turn.content}
                      onClick={() => copyText(`turn-${turn.id}`, turn.content)}
                      className="btn-press btn-ghost inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] text-[#52525b] hover:bg-[#f1f1f3] hover:text-[#09090b] disabled:opacity-40"
                    >
                      {copiedKey === `turn-${turn.id}` ? (
                        <>
                          <CheckIcon className="h-3 w-3 text-[#166534]" />
                          <span className="text-[#166534]">Copied</span>
                        </>
                      ) : (
                        <>
                          <CopyIcon className="h-3 w-3" />
                          <span>Copy</span>
                        </>
                      )}
                    </button>
                  </div>
                </div>

                {/* Pro Dark Carbon Tool Call Trace Cards */}
                {turn.toolCalls && turn.toolCalls.length > 0 && (
                  <div className="divide-y divide-[#252a34] border-b border-[#252a34] bg-[#0f1115]">
                    {turn.toolCalls.map((tc) => {
                      const key = `${turn.id}-${tc.id}`;
                      const isOpen = Boolean(expandedTools[key]);
                      const dotCls =
                        tc.ok === true
                          ? "bg-[#22c55e]"
                          : tc.ok === false
                            ? "bg-[#f87171]"
                            : "bg-[#38bdf8] animate-soft-pulse";
                      const barCls =
                        tc.ok === true
                          ? "bg-[#22c55e]/80"
                          : tc.ok === false
                            ? "bg-[#f87171]/80"
                            : "bg-[#38bdf8]/80";
                      const pct =
                        tc.durationMs !== undefined
                          ? Math.max(8, Math.min(100, Math.round((tc.durationMs / maxToolMs) * 100)))
                          : 35;

                      return (
                        <div key={tc.id}>
                          <button
                            type="button"
                            aria-expanded={isOpen}
                            onClick={() =>
                              setExpandedTools((p) => ({ ...p, [key]: !p[key] }))
                            }
                            className="flex w-full items-center justify-between gap-3 px-3.5 py-2 text-left transition-colors hover:bg-[#161920]"
                          >
                            <div className="flex min-w-0 items-center gap-2">
                              {isOpen ? (
                                <ChevronDownIcon className="h-3.5 w-3.5 shrink-0 text-[#64748b]" />
                              ) : (
                                <ChevronRightIcon className="h-3.5 w-3.5 shrink-0 text-[#64748b]" />
                              )}
                              <span
                                aria-hidden="true"
                                className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotCls}`}
                              />
                              <span className="font-mono-data truncate text-[12px] font-medium text-[#e5e7eb]">
                                {tc.tool}
                              </span>
                            </div>

                            <div className="flex shrink-0 items-center gap-2.5">
                              <div
                                aria-hidden="true"
                                className="hidden h-1.5 w-20 overflow-hidden rounded-full bg-[#1c202a] sm:block"
                              >
                                <div
                                  className={`h-full rounded-full transition-[width] duration-300 ${barCls}`}
                                  style={{ width: `${pct}%` }}
                                />
                              </div>
                              <span className="font-mono-data rounded border border-[#252a34] bg-[#161920] px-1.5 py-[1px] text-[10.5px] tabular-nums text-[#94a3b8]">
                                {tc.durationMs !== undefined ? `${tc.durationMs}ms` : "…"}
                              </span>
                            </div>
                          </button>
                          {isOpen && (
                            <pre className="font-mono-data overflow-x-auto border-t border-[#1f2430] bg-[#0b0d11] px-4 py-2.5 text-[11px] leading-relaxed text-[#cbd5e1]">
                              {JSON.stringify({ args: tc.args, result: tc.result }, null, 2)}
                            </pre>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                {/* Response Body */}
                <div className="px-4 py-4 space-y-3">
                  {!turn.streaming &&
                    turnTrace?.stage === "error" &&
                    (() => {
                      const formattedErr = formatRunError(
                        turnTrace.error || error || "Run failed.",
                      );
                      const completedTools = (turn.toolCalls ?? []).filter(
                        (tc) => tc.ok === true,
                      ).length;
                      const savedFiles = turnTrace.filesWritten ?? [];
                      const hasPartialProgress =
                        completedTools > 0 || savedFiles.length > 0 || Boolean(turn.hasArtifacts);
                      const canRetryTurn = Boolean(lastRunSnapshot && !busy && !isReviewer);
                      const detailCopyKey = `err-${turn.id}`;

                      return (
                        <div className="space-y-2.5">
                          {hasPartialProgress && (
                            <div className="rounded-lg border border-[#fde68a] bg-[#fffbeb] px-3.5 py-2.5 text-[12px] text-[#92400e] space-y-1.5">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <span className="font-semibold">
                                  Partial progress saved before error
                                </span>
                                {canRetryTurn && (
                                  <button
                                    type="button"
                                    onClick={handleRetryLastRun}
                                    className="btn-press inline-flex items-center gap-1 rounded-md border border-[#f59e0b]/40 bg-white px-2 py-0.5 text-[11px] font-medium text-[#92400e] hover:bg-[#fef3c7]"
                                  >
                                    <RefreshIcon className="h-3 w-3" />
                                    <span>Retry</span>
                                  </button>
                                )}
                              </div>
                              <p className="text-[11.5px] leading-snug text-[#92400e]/90">
                                {completedTools > 0 && (
                                  <span>
                                    {completedTools}{" "}
                                    {completedTools === 1 ? "tool call" : "tool calls"} completed
                                  </span>
                                )}
                                {completedTools > 0 && savedFiles.length > 0 && " · "}
                                {savedFiles.length > 0 && (
                                  <span>
                                    {savedFiles.length}{" "}
                                    {savedFiles.length === 1 ? "file" : "files"} saved
                                  </span>
                                )}
                                {completedTools === 0 &&
                                  savedFiles.length === 0 &&
                                  turn.hasArtifacts && <span>Generated artifacts were saved.</span>}
                              </p>
                              {savedFiles.length > 0 && (
                                <div className="flex flex-wrap gap-1.5 pt-0.5">
                                  {savedFiles.map((filePath) => {
                                    const baseName =
                                      filePath.split(/[/\\]/).pop() || filePath;
                                    return (
                                      <span
                                        key={filePath}
                                        title={filePath}
                                        className="font-mono-data inline-flex items-center gap-1 rounded border border-[#fde68a] bg-white px-2 py-[1px] text-[10.5px] text-[#78350f]"
                                      >
                                        <FileTextIcon className="h-3 w-3 shrink-0 text-[#b45309]" />
                                        <span className="max-w-[200px] truncate">
                                          {baseName}
                                        </span>
                                      </span>
                                    );
                                  })}
                                </div>
                              )}
                            </div>
                          )}

                          <div
                            role="alert"
                            className="rounded-lg border border-[#fecaca] bg-[#fef2f2] px-3.5 py-2.5 text-[12px] text-[#991b1b] space-y-2"
                          >
                            <div className="flex items-start justify-between gap-3">
                              <div className="min-w-0">
                                <div className="font-semibold leading-snug">
                                  {formattedErr.title}
                                </div>
                                <p className="mt-0.5 text-[11.5px] leading-snug text-[#991b1b]/90">
                                  {formattedErr.summary}
                                </p>
                              </div>
                              {canRetryTurn && !hasPartialProgress && (
                                <button
                                  type="button"
                                  onClick={handleRetryLastRun}
                                  className="btn-press shrink-0 inline-flex items-center gap-1 rounded-md border border-[#fecaca] bg-white px-2.5 py-1 text-[11px] font-medium text-[#991b1b] hover:bg-[#fee2e2]"
                                >
                                  <RefreshIcon className="h-3 w-3" />
                                  <span>Retry</span>
                                </button>
                              )}
                            </div>
                            {formattedErr.details && (
                              <details className="rounded border border-[#fecaca]/80 bg-white/75">
                                <summary className="cursor-pointer select-none px-2.5 py-1 text-[10.5px] font-medium text-[#991b1b]/90 hover:text-[#991b1b]">
                                  Technical details
                                </summary>
                                <div className="border-t border-[#fecaca]/60 px-2.5 py-2 space-y-1.5">
                                  <div className="flex justify-end">
                                    <button
                                      type="button"
                                      onClick={() =>
                                        copyText(detailCopyKey, formattedErr.details!)
                                      }
                                      className="btn-press inline-flex items-center gap-1 rounded border border-[#fecaca] bg-white px-2 py-0.5 text-[10px] font-medium text-[#991b1b] hover:bg-[#fef2f2]"
                                    >
                                      {copiedKey === detailCopyKey ? (
                                        <>
                                          <CheckIcon className="h-2.5 w-2.5 text-[#166534]" />
                                          <span className="text-[#166534]">Copied</span>
                                        </>
                                      ) : (
                                        <>
                                          <CopyIcon className="h-2.5 w-2.5" />
                                          <span>Copy</span>
                                        </>
                                      )}
                                    </button>
                                  </div>
                                  <pre className="font-mono-data max-h-[160px] overflow-y-auto whitespace-pre-wrap break-all text-[10.5px] leading-relaxed text-[#7f1d1d]">
                                    {formattedErr.details}
                                  </pre>
                                </div>
                              </details>
                            )}
                          </div>
                        </div>
                      );
                    })()}

                  {!turn.content && turn.streaming ? (
                    <div className="flex items-center gap-2 text-[12.5px] text-[#71717a]">
                      <span>
                        {turnTrace ? deriveStageLabel(turnTrace.stage) : livePhase || "Thinking…"}
                      </span>
                      <span className="streaming-cursor" aria-hidden="true" />
                    </div>
                  ) : !turn.content && turnTrace?.stage === "error" ? null : showRaw ? (
                    <pre className="font-mono-data overflow-x-auto whitespace-pre-wrap rounded-lg border border-[#e4e4e7] bg-[#fafafa] p-3 text-[12px] leading-relaxed text-[#27272a]">
                      {turn.content}
                      {turn.streaming && (
                        <span className="streaming-cursor" aria-hidden="true" />
                      )}
                    </pre>
                  ) : (
                    <div>
                      <MarkdownRenderer content={turn.content} />
                      {turn.streaming && (
                        <span
                          className="streaming-cursor inline-block"
                          aria-hidden="true"
                        />
                      )}
                      {((turn.kbCitations && turn.kbCitations.length > 0) ||
                        turn.kbLowConfidence ||
                        (turn.kbSkippedModelMismatch ?? 0) > 0 ||
                        (turn.kbSkippedDimMismatch ?? 0) > 0) &&
                        (() => {
                          const allCitations = turn.kbCitations ?? [];
                          const { cited, retrieved } = partitionKbCitations(
                            allCitations,
                            turn.content,
                          );
                          const isRetrievedOpen = Boolean(expandedRetrieved[turn.id]);
                          const skippedModel = turn.kbSkippedModelMismatch ?? 0;
                          const skippedDim = turn.kbSkippedDimMismatch ?? 0;
                          const showWarnings =
                            Boolean(turn.kbLowConfidence) || skippedModel > 0 || skippedDim > 0;
                          const renderChip = (
                            cite: KbCitation,
                            citeIdx: number,
                            dotClass: string,
                            keyPrefix: string,
                          ) => {
                            const name = cite.filename || cite.document_id || "source";
                            const label =
                              typeof cite.page_no === "number"
                                ? `${name} · p.${cite.page_no}`
                                : name;
                            const scoreText =
                              typeof cite.score === "number" && Number.isFinite(cite.score)
                                ? `score ${cite.score.toFixed(4)}`
                                : "";
                            const tooltip = scoreText ? `${label} (${scoreText})` : label;
                            return (
                              <button
                                key={`${keyPrefix}-${cite.document_id}-${cite.chunk_id}-${citeIdx}`}
                                type="button"
                                onClick={() => openCitation(cite, precedingUserPrompt)}
                                title={tooltip}
                                className="btn-press inline-flex max-w-[240px] items-center gap-1.5 rounded-full border border-[#e4e4e7] bg-[#fafafa] px-2.5 py-0.5 text-[11px] font-medium text-[#27272a] transition-colors hover:border-[#d4d4d8] hover:bg-[#f4f4f5]"
                              >
                                <span
                                  aria-hidden="true"
                                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotClass}`}
                                />
                                <span className="truncate font-mono-data">{label}</span>
                              </button>
                            );
                          };

                          return (
                            <div
                              aria-label="Knowledge Base citations"
                              className="mt-3 space-y-2 border-t border-[#f4f4f5] pt-2.5"
                            >
                              {showWarnings && (
                                <div className="flex flex-wrap items-center gap-1.5">
                                  {turn.kbLowConfidence && (
                                    <span
                                      title={
                                        turn.kbAbstentionReason ||
                                        "Insufficient KB evidence to ground this answer confidently."
                                      }
                                      className="inline-flex items-center gap-1.5 rounded-full border border-[#fde68a] bg-[#fffbeb] px-2.5 py-0.5 text-[11px] font-medium text-[#92400e]"
                                    >
                                      <span
                                        aria-hidden="true"
                                        className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#f59e0b]"
                                      />
                                      <span>
                                        Low confidence
                                        {turn.kbAbstentionReason
                                          ? ` · ${turn.kbAbstentionReason}`
                                          : ""}
                                      </span>
                                    </span>
                                  )}
                                  {skippedModel > 0 && (
                                    <span
                                      title="Some vector embeddings were skipped due to embedding model mismatch."
                                      className="font-mono-data inline-flex items-center gap-1.5 rounded-full border border-[#fde68a] bg-[#fffbeb] px-2.5 py-0.5 text-[11px] font-medium text-[#92400e]"
                                    >
                                      <span
                                        aria-hidden="true"
                                        className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#f59e0b]"
                                      />
                                      <span>
                                        {skippedModel} skipped (model mismatch)
                                      </span>
                                    </span>
                                  )}
                                  {skippedDim > 0 && (
                                    <span
                                      title="Some vector embeddings were skipped due to vector dimension mismatch."
                                      className="font-mono-data inline-flex items-center gap-1.5 rounded-full border border-[#fde68a] bg-[#fffbeb] px-2.5 py-0.5 text-[11px] font-medium text-[#92400e]"
                                    >
                                      <span
                                        aria-hidden="true"
                                        className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#f59e0b]"
                                      />
                                      <span>
                                        {skippedDim} skipped (dim mismatch)
                                      </span>
                                    </span>
                                  )}
                                </div>
                              )}
                              {allCitations.length > 0 && (
                                <>
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    {cited.map((cite, citeIdx) =>
                                      renderChip(cite, citeIdx, "bg-[#22c55e]", "cited"),
                                    )}
                                    {retrieved.length > 0 && (
                                      <button
                                        type="button"
                                        aria-expanded={isRetrievedOpen}
                                        onClick={() =>
                                          setExpandedRetrieved((prev) => ({
                                            ...prev,
                                            [turn.id]: !prev[turn.id],
                                          }))
                                        }
                                        className="btn-press inline-flex items-center gap-1.5 rounded-full border border-[#e4e4e7] bg-white px-2.5 py-0.5 text-[11px] font-medium text-[#71717a] transition-colors hover:border-[#d4d4d8] hover:bg-[#fafafa] hover:text-[#27272a]"
                                      >
                                        <span
                                          aria-hidden="true"
                                          className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#a1a1aa]"
                                        />
                                        <span>Retrieved ({retrieved.length}) for context</span>
                                        {isRetrievedOpen ? (
                                          <ChevronDownIcon className="h-3 w-3 shrink-0" />
                                        ) : (
                                          <ChevronRightIcon className="h-3 w-3 shrink-0" />
                                        )}
                                      </button>
                                    )}
                                  </div>
                                  {retrieved.length > 0 && isRetrievedOpen && (
                                    <div className="flex flex-wrap items-center gap-1.5">
                                      {retrieved.map((cite, citeIdx) =>
                                        renderChip(cite, citeIdx, "bg-[#a1a1aa]", "retrieved"),
                                      )}
                                    </div>
                                  )}
                                </>
                              )}
                            </div>
                          );
                        })()}
                    </div>
                  )}
                </div>
              </article>
            );
          })}
          <div ref={threadEndRef} className="h-3 scroll-mb-32" />
        </section>
      )}

      {/* Elevated Floating Composer */}
      <form
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          void submitTask();
        }}
        onDragOver={onDragOver}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            setIsDragging(false);
          }
        }}
        onDrop={onDrop}
        className={`surface-elevated overflow-hidden rounded-xl border bg-white transition-shadow ${
          turns.length > 0
            ? "sticky bottom-4 z-20 mt-auto shadow-[0_10px_32px_rgba(9,9,11,0.09)]"
            : ""
        } ${
          isDragging
            ? "border-[#2563eb] ring-4 ring-[#bfdbfe]/60"
            : "border-[#e4e4e7] focus-within:border-[#d4d4d8]"
        }`}
      >
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*,.heic,.heif,.pdf,application/pdf"
          multiple
          aria-label="Attach image or PDF"
          className="hidden"
          onChange={(e) => {
            if (e.target.files?.length) {
              void addImageFiles(e.target.files);
              e.target.value = "";
            }
          }}
        />

        {images.length > 0 && (
          <div className="flex flex-wrap gap-2 border-b border-[#e4e4e7] bg-[#fafafa] px-3 py-2">
            {images.map((img) => (
              <div
                key={img.id}
                className="flex items-center gap-2 rounded-lg border border-[#e4e4e7] bg-white p-1 pr-2 shadow-[0_1px_2px_rgba(9,9,11,0.04)]"
              >
                {img.isPdf ? (
                  <div className="font-mono-data flex h-8 w-8 shrink-0 items-center justify-center rounded bg-[#fef2f2] text-[9.5px] font-semibold text-[#991b1b]">
                    PDF
                  </div>
                ) : img.isHeic ? (
                  <div className="font-mono-data flex h-8 w-8 shrink-0 items-center justify-center rounded bg-[#0f1115] text-[9.5px] font-semibold text-[#38bdf8]">
                    HEIC
                  </div>
                ) : (
                  <img
                    src={img.dataUrl}
                    alt={img.name}
                    className="h-8 w-8 rounded object-cover"
                  />
                )}
                <div className="min-w-0 leading-tight">
                  <div className="max-w-[120px] truncate text-[11.5px] font-medium text-[#09090b]">
                    {img.name}
                  </div>
                  <div className="font-mono-data flex items-center gap-1 text-[10px] text-[#71717a]">
                    <span>{formatBytes(img.sizeBytes)}</span>
                    {img.isPdf && (
                      <span className="rounded bg-[#fef2f2] px-1 text-[9px] font-medium text-[#991b1b]">
                        PDF
                      </span>
                    )}
                    {img.isHeic && (
                      <span className="rounded bg-[#eff6ff] px-1 text-[9px] font-medium text-[#1d4ed8]">
                        HEIC→PNG
                      </span>
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setImages((p) => p.filter((x) => x.id !== img.id))}
                  aria-label={`Remove ${img.name}`}
                  className="rounded p-0.5 text-[#71717a] hover:bg-[#fef2f2] hover:text-[#991b1b]"
                >
                  <CloseIcon className="h-3 w-3" />
                </button>
              </div>
            ))}
          </div>
        )}

        <textarea
          ref={textareaRef}
          rows={1}
          value={prompt}
          onChange={(e) => {
            setPrompt(e.target.value);
            const el = e.currentTarget;
            el.style.height = "auto";
            el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
          }}
          onPaste={handlePaste}
          onKeyDown={onKeyDown}
          disabled={isReviewer || busy}
          placeholder={
            isReviewer ? "Read-only reviewer session" : "Ask a task, paste or drop an image…"
          }
          className="block w-full resize-none bg-white px-3 py-1 text-[13px] leading-[22px] text-[#09090b] placeholder-[#71717a] outline-none disabled:cursor-not-allowed disabled:bg-[#fafafa] disabled:text-[#71717a]"
          style={{
            height: prompt ? undefined : "30px",
            minHeight: "30px",
            maxHeight: "200px",
            overflowY: prompt ? "auto" : "hidden",
          }}
        />

        {agentMode && images.length > 0 && (
          <div className="border-t border-[#fde68a] bg-[#fffbeb] px-4 py-1 text-[11px] text-[#92400e]">
            Image attached — using Vision streaming instead of agent tool loop.
          </div>
        )}

        {workspaceHasRoot && !agentMode && !isReviewer && (
          <div className="flex items-center justify-between gap-2 border-t border-[#fde68a] bg-[#fffbeb] px-4 py-1 text-[11px] text-[#92400e]">
            <span>
              Folder <strong>{workspaceDisplayName}</strong> is attached, but Direct Chat cannot read or edit folder files.
            </span>
            <button
              type="button"
              onClick={() => setAgentMode(true)}
              className="shrink-0 rounded border border-[#f59e0b]/40 bg-white px-2 py-0.5 font-medium text-[#92400e] hover:bg-[#fef3c7]"
            >
              Enable Agent
            </button>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-1 border-t border-[#e4e4e7] bg-[#fafafa] px-2 py-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <div
              role="group"
              aria-label="Execution mode"
              className="inline-flex rounded-md border border-[#e4e4e7] bg-[#f4f4f5] p-0.5"
            >
              {MODES.map((m) => (
                <button
                  key={m.value}
                  type="button"
                  disabled={isReviewer}
                  onClick={() => setMode(m.value)}
                  className={`rounded px-2 py-0.5 text-[11.5px] font-medium transition-colors ${
                    mode === m.value
                      ? "bg-white text-[#09090b] shadow-[0_1px_1px_rgba(9,9,11,0.06)]"
                      : "text-[#52525b] hover:text-[#09090b]"
                  }`}
                >
                  {m.label}
                </button>
              ))}
            </div>

            <button
              type="button"
              disabled={isReviewer || busy}
              aria-pressed={agentMode}
              onClick={() => setAgentMode((v) => !v)}
              className={`btn-press inline-flex items-center gap-1.5 rounded-md border px-2.5 py-0.5 text-[11.5px] font-medium ${
                agentMode
                  ? "border-[#09090b] bg-[#09090b] text-white"
                  : "border-[#e4e4e7] bg-white text-[#52525b] hover:text-[#09090b]"
              }`}
            >
              <span
                aria-hidden="true"
                className={`h-1.5 w-1.5 rounded-full ${
                  agentMode ? "bg-[#22c55e]" : "bg-[#a1a1aa]"
                }`}
              />
              <SparkIcon className="h-3 w-3" />
              <span>Agent</span>
            </button>

            <button
              type="button"
              disabled={isReviewer || busy}
              aria-pressed={useKb}
              title="Ground replies in local Knowledge Base"
              onClick={() =>
                setUseKb((v) => {
                  if (v) setKbDepartment("");
                  return !v;
                })
              }
              className={`btn-press inline-flex items-center gap-1.5 rounded-md border px-2.5 py-0.5 text-[11.5px] font-medium ${
                useKb
                  ? "border-[#09090b] bg-[#09090b] text-white"
                  : "border-[#e4e4e7] bg-white text-[#52525b] hover:text-[#09090b]"
              }`}
            >
              <span
                aria-hidden="true"
                className={`h-1.5 w-1.5 rounded-full ${
                  useKb ? "bg-[#22c55e]" : "bg-[#a1a1aa]"
                }`}
              />
              <KnowledgeIcon className="h-3 w-3" />
              <span>KB</span>
            </button>

            {useKb && (
              <select
                value={kbDepartment}
                disabled={isReviewer || busy}
                aria-label="Knowledge Base department filter"
                onChange={(e) => setKbDepartment(e.target.value)}
                className="h-[24px] rounded-md border border-[#e4e4e7] bg-white px-2 text-[11px] font-medium text-[#27272a] outline-none hover:border-[#d4d4d8] focus:border-[#09090b] disabled:cursor-not-allowed disabled:opacity-50"
              >
                {KB_DEPARTMENTS.map((dept) => (
                  <option key={dept.value || "all"} value={dept.value}>
                    {dept.label}
                  </option>
                ))}
              </select>
            )}

            <button
              type="button"
              disabled={isReviewer || busy}
              onClick={() => fileInputRef.current?.click()}
              aria-label="Attach image or PDF"
              title="Attach image, HEIC, or PDF"
              className={`btn-press inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11.5px] ${
                images.length > 0
                  ? "border-[#bfdbfe] bg-[#eff6ff] font-medium text-[#1d4ed8]"
                  : "border-[#e4e4e7] bg-white text-[#52525b] hover:text-[#09090b]"
              }`}
            >
              <ImageIcon className="h-3.5 w-3.5" />
              <span>Attach</span>
              {images.length > 0 && (
                <span className="font-mono-data rounded bg-[#1d4ed8] px-1 text-[9.5px] text-white">
                  {images.length}
                </span>
              )}
            </button>

            <button
              type="button"
              aria-pressed={workspaceOpen}
              onClick={handleOpenFolderClick}
              title={
                workspaceHasRoot
                  ? `Active workspace: ${workspaceInfo?.root ?? workspaceDisplayName} (toggle Files & Editor)`
                  : "Open a local project folder"
              }
              className={`btn-press inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11.5px] transition-colors ${
                workspaceHasRoot
                  ? workspaceOpen
                    ? "border-[#09090b] bg-[#09090b] font-medium text-white"
                    : "border-[#e4e4e7] bg-white font-medium text-[#27272a] hover:bg-[#f4f4f5] hover:text-[#09090b]"
                  : "border-[#e4e4e7] bg-white text-[#52525b] hover:bg-[#f4f4f5] hover:text-[#09090b]"
              }`}
            >
              {workspaceHasRoot && (
                <span
                  aria-hidden="true"
                  className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#22c55e]"
                />
              )}
              <svg
                fill="none"
                stroke="currentColor"
                strokeWidth={1.5}
                strokeLinecap="round"
                strokeLinejoin="round"
                viewBox="0 0 24 24"
                aria-hidden="true"
                className="h-3.5 w-3.5 shrink-0"
              >
                <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z" />
              </svg>
              <span className="max-w-[140px] truncate">
                {workspaceHasRoot
                  ? `Folder: ${workspaceDisplayName}`
                  : "Open Folder"}
              </span>
            </button>
          </div>

          <div className="flex items-center gap-2">
            {busy ? (
              <button
                type="button"
                onClick={() => void handleStop()}
                className="btn-press inline-flex h-7 items-center gap-1.5 rounded-md border border-[#fecaca] bg-[#fef2f2] px-2.5 text-[12px] font-medium text-[#991b1b] hover:bg-[#fee2e2]"
              >
                <StopIcon className="h-3 w-3" />
                <span>Stop</span>
              </button>
            ) : (
              <>
                <span className="hidden items-center gap-0.5 text-[11px] text-[#71717a] sm:inline-flex">
                  <kbd className="kbd-key">⌘</kbd>
                  <kbd className="kbd-key">↵</kbd>
                </span>
                <button
                  type="submit"
                  disabled={isReviewer || (!prompt.trim() && images.length === 0)}
                  className="btn-press btn-primary inline-flex h-7 items-center gap-1 rounded-md px-3 text-[12px] font-medium"
                >
                  <span>Run</span>
                  <ArrowUpIcon className="h-3 w-3" />
                </button>
              </>
            )}
          </div>
        </div>
      </form>

      {/* Compact Artifact Chips Row */}
      {artifacts.length > 0 && (
        <section aria-label="Artifacts" className="space-y-2">
          <div className="flex items-center justify-between px-0.5">
            <span className="font-mono-data text-[11px] font-medium text-[#71717a]">
              ARTIFACTS ({artifacts.length})
            </span>
            <button
              type="button"
              disabled={artifactsRefreshing}
              onClick={() => void refreshArtifacts()}
              className="btn-press btn-ghost inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] text-[#52525b] hover:bg-[#f1f1f3] hover:text-[#09090b]"
            >
              <RefreshIcon
                className={`h-3 w-3 ${artifactsRefreshing ? "animate-soft-pulse" : ""}`}
              />
              <span>Refresh</span>
            </button>
          </div>

          <div className="flex flex-wrap gap-2">
            {artifacts.map((item) => {
              const Icon = getArtifactIcon(item.name);
              const key = `hash-${item.path}`;
              return (
                <div
                  key={item.path}
                  className="surface-card flex max-w-full items-center gap-2 rounded-lg border border-[#e4e4e7] bg-white px-2.5 py-1.5 text-[11.5px] shadow-[0_1px_2px_rgba(9,9,11,0.03)]"
                >
                  <Icon className="h-3.5 w-3.5 shrink-0 text-[#52525b]" />
                  <span
                    title={item.path}
                    className="font-mono-data max-w-[190px] truncate font-medium text-[#09090b]"
                  >
                    {item.name || item.path}
                  </span>
                  <span className="font-mono-data shrink-0 text-[10.5px] text-[#71717a]">
                    {formatBytes(item.size_bytes)}
                  </span>
                  <button
                    type="button"
                    onClick={() => copyText(key, item.sha256)}
                    title={`Copy SHA-256: ${item.sha256}`}
                    className="btn-press font-mono-data inline-flex shrink-0 items-center gap-1 rounded border border-[#252a34] bg-[#0f1115] px-1.5 py-[1px] text-[10px] text-[#cbd5e1] hover:bg-[#1c202a]"
                  >
                    {copiedKey === key ? (
                      <>
                        <CheckIcon className="h-2.5 w-2.5 text-[#86efac]" />
                        <span className="text-[#86efac]">Copied</span>
                      </>
                    ) : (
                      <span>{item.sha256.slice(0, 8)}</span>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDownload(item)}
                    aria-label={`Download ${item.name || item.path}`}
                    className="btn-press inline-flex shrink-0 items-center gap-1 rounded-md border border-[#e4e4e7] bg-[#fafafa] px-2 py-0.5 text-[10.5px] font-medium text-[#27272a] hover:border-[#d4d4d8] hover:bg-[#f1f1f3]"
                  >
                    <DownloadIcon className="h-3 w-3" />
                    <span>Download</span>
                  </button>
                </div>
              );
            })}
          </div>
        </section>
      )}
        </div>

        {showTracePanel && selectedTrace && (
          <aside
            aria-label="Live run trace"
            className="hidden lg:block lg:sticky lg:top-[68px]"
          >
            <RunTracePanel
              trace={selectedTrace}
              liveElapsedSec={elapsedSec}
              isRunning={isSelectedRunning}
              onClose={() => setTraceOpen(false)}
              onSelectCitation={(cite) => openCitation(cite)}
              onRetry={lastRunSnapshot && !busy && !isReviewer ? handleRetryLastRun : undefined}
            />
          </aside>
        )}
      </div>
      {showTracePanel && selectedTrace && (
        <div
          className="fixed inset-0 z-40 lg:hidden"
          role="dialog"
          aria-modal="true"
          aria-label="Live run trace"
        >
          <div
            className="absolute inset-0 bg-[#09090b]/28 backdrop-blur-[2px]"
            onClick={() => setTraceOpen(false)}
          />
          <aside className="fixed inset-y-0 right-0 z-40 w-[min(360px,92vw)] overflow-y-auto bg-white shadow-xl">
            <RunTracePanel
              trace={selectedTrace}
              liveElapsedSec={elapsedSec}
              isRunning={isSelectedRunning}
              onClose={() => setTraceOpen(false)}
              onSelectCitation={(cite) => openCitation(cite)}
              onRetry={lastRunSnapshot && !busy && !isReviewer ? handleRetryLastRun : undefined}
            />
          </aside>
        </div>
      )}
      {workspaceOpen && (
        <div
          className="fixed inset-0 z-40 flex justify-end"
          role="dialog"
          aria-modal="true"
          aria-label="Workspace files and code editor"
        >
          <div
            className="absolute inset-0 bg-[#09090b]/28 backdrop-blur-[2px]"
            onClick={() => setWorkspaceOpen(false)}
          />
          <aside className="relative z-10 flex h-full w-full max-w-5xl flex-col overflow-hidden border-l border-[#e4e4e7] bg-white shadow-2xl">
            <WorkspacePage
              session={session}
              compact
              initialShowPathInput={workspaceInitialShowPathInput}
              initialError={workspaceFallbackReason}
              onClose={() => setWorkspaceOpen(false)}
              onWorkspaceChange={(nextWs) => {
                if (nextWs?.root) {
                  setAgentMode(true);
                }
                onWorkspaceChange?.(nextWs);
              }}
              onAskWorkbench={(nextPrompt) => {
                setAgentMode(true);
                setPrompt(nextPrompt);
                setWorkspaceOpen(false);
                window.setTimeout(() => textareaRef.current?.focus(), 20);
              }}
            />
          </aside>
        </div>
      )}
      <MemoryDrawer
        open={memoryOpen}
        onClose={() => setMemoryOpen(false)}
        token={session.token}
        isReviewer={isReviewer}
        activeConversationId={conversationId}
        refreshSignal={memoryRefreshSignal}
        onSelectConversation={handleSelectConversation}
        onNewChat={handleNewChat}
        onDeletedConversation={handleDeletedConversation}
        onCompacted={handleCompacted}
        onFactsChanged={(count) => setPinnedFactsCount(count)}
      />
      <CitationDrawer
        open={citationOpen}
        citation={activeCitation}
        loading={citationLoading}
        error={citationError}
        query={citationQuery}
        onClose={() => setCitationOpen(false)}
        onOpenKnowledgeBase={
          onNavigate
            ? () => {
                setCitationOpen(false);
                onNavigate("knowledge");
              }
            : undefined
        }
      />
    </div>
  );
}
