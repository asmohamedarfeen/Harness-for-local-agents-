import { useEffect, useMemo, useRef, useState } from "react";
import type { KbCitation, ToolCallTrace } from "../types/api";
import { deriveStageLabel, type RunStage, type RunTrace, type TraceEventEntry } from "../types/trace";
import { Badge, type BadgeTone } from "./Badge";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  CopyIcon,
  FileTextIcon,
} from "./Icons";

export interface FormattedRunError {
  title: string;
  summary: string;
  details: string | null;
}

export function formatRunError(raw: string): FormattedRunError {
  const text = (raw || "").trim();
  if (!text) {
    return {
      title: "Run failed",
      summary: "An unexpected error occurred. Try retrying the turn.",
      details: null,
    };
  }

  const lower = text.toLowerCase();

  if (lower.includes("missing content or tool_calls")) {
    return {
      title: "Model ended without a final answer",
      summary:
        "The model finished reasoning (or hit a token limit) without emitting a final reply. Try retrying the turn.",
      details: text,
    };
  }

  if (lower.includes("ollama http")) {
    const statusMatch = text.match(/ollama http\s+(\d{3})/i);
    const statusCode = statusMatch ? statusMatch[1] : "";
    return {
      title: statusCode
        ? `Model server error (HTTP ${statusCode})`
        : "Model server error",
      summary:
        "The local Ollama server returned an error response. Try retrying the turn or check the technical details.",
      details: text,
    };
  }

  if (lower.includes("timeout") || lower.includes("timed out")) {
    return {
      title: "Model request timed out",
      summary:
        "The local model took too long to respond. Try retrying or narrowing your prompt.",
      details: text,
    };
  }

  if (lower.includes("connection refused")) {
    return {
      title: "Model server unreachable",
      summary:
        "Could not connect to the local model server. Make sure Ollama is running, then retry.",
      details: text,
    };
  }

  // Split trailing raw JSON payload (e.g. "Some error: {...}") so the main box stays readable
  const jsonStart = text.indexOf("{");
  if (jsonStart >= 0) {
    const prefix = text
      .slice(0, jsonStart)
      .replace(/[:\s-]+$/, "")
      .trim();
    const trailing = text.slice(jsonStart).trim();
    if (trailing.endsWith("}") || trailing.length > 80) {
      return {
        title: prefix ? "Run failed" : "Model error",
        summary:
          prefix ||
          "The model returned an error payload. Open technical details for the full response.",
        details: text,
      };
    }
  }

  if (text.length > 220) {
    return {
      title: "Run failed",
      summary: `${text.slice(0, 180).trim()}…`,
      details: text,
    };
  }

  return {
    title: "Run failed",
    summary: text,
    details: null,
  };
}

export interface RunTracePanelProps {
  trace: RunTrace | null;
  liveElapsedSec: number;
  isRunning: boolean;
  onClose?: () => void;
  onSelectCitation?: (citation: KbCitation) => void;
  onRetry?: () => void;
}

type NodeKey = "route" | "plan" | "think" | "tools" | "stream";
type NodeStatus = "pending" | "active" | "done" | "skipped" | "error";

interface PipelineNode {
  key: NodeKey;
  label: string;
  status: NodeStatus;
}

const STAGE_BADGE_TONE: Record<RunStage, BadgeTone> = {
  idle: "neutral",
  routing: "blue",
  loading: "yellow",
  planning: "blue",
  thinking: "blue",
  tools: "blue",
  streaming: "blue",
  done: "green",
  stopped: "neutral",
  error: "red",
};

const EVENT_DOT_COLOR: Record<TraceEventEntry["tone"], string> = {
  neutral: "bg-[#71717a]",
  blue: "bg-[#60a5fa]",
  green: "bg-[#4ade80]",
  yellow: "bg-[#fbbf24]",
  red: "bg-[#f87171]",
};

function formatElapsed(sec: number): string {
  const safe = Number.isFinite(sec) && sec >= 0 ? sec : 0;
  if (safe < 10) return `${safe.toFixed(2)}s`;
  if (safe < 60) return `${safe.toFixed(1)}s`;
  const mins = Math.floor(safe / 60);
  const rem = Math.round(safe - mins * 60);
  return `${mins}m ${String(rem).padStart(2, "0")}s`;
}

function formatOffset(sec: number): string {
  const safe = Number.isFinite(sec) && sec >= 0 ? sec : 0;
  return `+${safe.toFixed(2)}s`;
}

function formatDurationMs(ms?: number): string {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

function basename(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

function memoryBarColor(pct: number): string {
  if (pct >= 82) return "bg-[#dc2626]";
  if (pct >= 70) return "bg-[#d97706]";
  if (pct >= 55) return "bg-[#2563eb]";
  return "bg-[#16a34a]";
}

function formatTierShort(tier: string): string | null {
  if (!tier || tier === "none") return null;
  if (tier.startsWith("tier1")) return "tier1";
  if (tier.startsWith("tier2")) return "tier2";
  if (tier.startsWith("tier3")) return "tier3";
  return tier;
}

function tierBadgeTone(tier: string): BadgeTone {
  if (tier.startsWith("tier3")) return "red";
  if (tier.startsWith("tier2")) return "yellow";
  if (tier.startsWith("tier1")) return "blue";
  return "neutral";
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function derivePipelineNodes(trace: RunTrace, isRunning: boolean): PipelineNode[] {
  const { stage, model, agentMode, thinkingText, isThinkingOpen, toolCalls, events } = trace;
  const isFinished = stage === "done" || stage === "stopped" || stage === "error";
  const hasAnyTool = toolCalls.length > 0;
  const hasRunningTool = toolCalls.some((t) => t.ok === undefined);
  const hasFailedTool = toolCalls.some((t) => t.ok === false);
  const hasThinking = thinkingText.trim().length > 0;
  const hasPlanEvent = events.some((e) =>
    e.event.toLowerCase().includes("plan") || e.event.toLowerCase().includes("step"),
  );

  // Route
  let routeStatus: NodeStatus = "pending";
  if (stage === "routing" || stage === "loading") {
    routeStatus = "active";
  } else if (
    Boolean(model) ||
    stage === "planning" ||
    stage === "thinking" ||
    stage === "tools" ||
    stage === "streaming" ||
    stage === "done"
  ) {
    routeStatus = "done";
  } else if (stage === "error" && !model) {
    routeStatus = "error";
  }

  // Plan
  let planStatus: NodeStatus = "pending";
  if (stage === "planning") {
    planStatus = "active";
  } else if (agentMode) {
    if (
      stage === "thinking" ||
      stage === "tools" ||
      stage === "streaming" ||
      stage === "done" ||
      hasPlanEvent ||
      hasAnyTool ||
      hasThinking
    ) {
      planStatus = "done";
    } else if (isFinished && !hasPlanEvent) {
      planStatus = "skipped";
    }
  } else if (stage === "thinking" || stage === "tools" || stage === "streaming" || isFinished) {
    planStatus = "skipped";
  }

  // Think
  let thinkStatus: NodeStatus = "pending";
  if (stage === "thinking" || (isRunning && isThinkingOpen)) {
    thinkStatus = "active";
  } else if (hasThinking) {
    thinkStatus = "done";
  } else if (stage === "streaming" || stage === "tools" || isFinished) {
    thinkStatus = "skipped";
  }

  // Tools
  let toolsStatus: NodeStatus = "pending";
  if (stage === "tools" || (isRunning && hasRunningTool)) {
    toolsStatus = "active";
  } else if (hasAnyTool) {
    toolsStatus = hasFailedTool && toolCalls.every((t) => t.ok === false) ? "error" : "done";
  } else if (stage === "streaming" || isFinished) {
    toolsStatus = "skipped";
  }

  // Stream
  let streamStatus: NodeStatus = "pending";
  if (stage === "streaming") {
    streamStatus = "active";
  } else if (stage === "done") {
    streamStatus = "done";
  } else if (stage === "error") {
    streamStatus = "error";
  } else if (stage === "stopped") {
    streamStatus = "skipped";
  }

  return [
    { key: "route", label: "Route", status: routeStatus },
    { key: "plan", label: "Plan", status: planStatus },
    { key: "think", label: "Think", status: thinkStatus },
    { key: "tools", label: "Tools", status: toolsStatus },
    { key: "stream", label: "Stream", status: streamStatus },
  ];
}

function StatusDot({ stage, isRunning }: { stage: RunStage; isRunning: boolean }) {
  if (isRunning || stage === "routing" || stage === "planning" || stage === "thinking" || stage === "tools" || stage === "streaming") {
    return (
      <span
        aria-hidden="true"
        className="h-2 w-2 shrink-0 rounded-full bg-[#1d4ed8] ring-2 ring-[#1d4ed8]/20 animate-soft-pulse"
      />
    );
  }
  if (stage === "loading") {
    return (
      <span
        aria-hidden="true"
        className="h-2 w-2 shrink-0 rounded-full bg-[#92400e] ring-2 ring-[#92400e]/20 animate-soft-pulse"
      />
    );
  }
  if (stage === "done") {
    return (
      <span
        aria-hidden="true"
        className="h-2 w-2 shrink-0 rounded-full bg-[#166534] ring-2 ring-[#166534]/15"
      />
    );
  }
  if (stage === "error") {
    return (
      <span
        aria-hidden="true"
        className="h-2 w-2 shrink-0 rounded-full bg-[#991b1b] ring-2 ring-[#991b1b]/20"
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      className="h-2 w-2 shrink-0 rounded-full bg-[#a1a1aa]"
    />
  );
}

function ToolCallRow({
  call,
  maxDurationMs,
}: {
  call: ToolCallTrace;
  maxDurationMs: number;
}) {
  const [expanded, setExpanded] = useState(false);
  const running = call.ok === undefined;
  const failed = call.ok === false;
  const barPct =
    typeof call.durationMs === "number" && maxDurationMs > 0
      ? Math.max(6, Math.min(100, Math.round((call.durationMs / maxDurationMs) * 100)))
      : 0;

  return (
    <div className="rounded-lg border border-[#e4e4e7] bg-white overflow-hidden">
      <button
        type="button"
        onClick={() => setExpanded((prev) => !prev)}
        className="w-full px-2.5 py-2 text-left flex items-center gap-2 hover:bg-[#fafafa] transition-colors cursor-pointer"
        aria-expanded={expanded}
      >
        <span className="shrink-0 flex items-center justify-center w-3.5 h-3.5">
          {running ? (
            <span
              aria-hidden="true"
              className="h-2 w-2 rounded-full bg-[#1d4ed8] ring-2 ring-[#1d4ed8]/20 animate-soft-pulse"
            />
          ) : failed ? (
            <span className="inline-flex h-3.5 w-3.5 items-center justify-center rounded-full bg-[#fef2f2] text-[#991b1b] border border-[#fecaca]">
              <CloseIcon className="w-2.5 h-2.5" />
            </span>
          ) : (
            <span className="inline-flex h-3.5 w-3.5 items-center justify-center rounded-full bg-[#f0fdf4] text-[#166534] border border-[#bbf7d0]">
              <CheckIcon className="w-2.5 h-2.5" />
            </span>
          )}
        </span>

        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-2">
            <span className="font-mono-data text-[11.5px] font-medium text-[#09090b] truncate">
              {call.tool}
            </span>
            <span className="font-mono-data text-[10.5px] text-[#71717a] shrink-0">
              {running ? "running…" : formatDurationMs(call.durationMs)}
            </span>
          </div>
          {!running && barPct > 0 && (
            <div className="mt-1 h-[3px] w-full rounded-full bg-[#f1f1f3] overflow-hidden">
              <div
                className={`h-full rounded-full transition-all duration-300 ${
                  failed ? "bg-[#dc2626]" : "bg-[#09090b]"
                }`}
                style={{ width: `${barPct}%` }}
              />
            </div>
          )}
        </div>

        <span className="text-[#71717a] shrink-0">
          {expanded ? (
            <ChevronDownIcon className="w-3 h-3" />
          ) : (
            <ChevronRightIcon className="w-3 h-3" />
          )}
        </span>
      </button>

      {expanded && (
        <div className="border-t border-[#252a34] bg-[#0f1115] px-2.5 py-2 space-y-2">
          <div>
            <div className="font-mono-data text-[9.5px] uppercase tracking-[0.06em] text-[#8b93a5] mb-1">
              Args
            </div>
            <pre className="font-mono-data text-[10.5px] leading-[1.45] text-[#e4e7ec] whitespace-pre-wrap break-words max-h-[140px] overflow-y-auto">
              {safeJson(call.args)}
            </pre>
          </div>
          {call.result !== undefined && (
            <div className="pt-1.5 border-t border-[#1c202a]">
              <div className="font-mono-data text-[9.5px] uppercase tracking-[0.06em] text-[#8b93a5] mb-1">
                Result
              </div>
              <pre className="font-mono-data text-[10.5px] leading-[1.45] text-[#cbd5e1] whitespace-pre-wrap break-words max-h-[160px] overflow-y-auto">
                {typeof call.result === "string" ? call.result : safeJson(call.result)}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function RunTracePanel({
  trace,
  liveElapsedSec,
  isRunning,
  onClose,
  onSelectCitation,
  onRetry,
}: RunTracePanelProps) {
  const [thinkingManual, setThinkingManual] = useState<{ turnId: string; open: boolean } | null>(
    null,
  );
  const [logOpen, setLogOpen] = useState(true);
  const [copiedThink, setCopiedThink] = useState(false);
  const [copiedError, setCopiedError] = useState(false);

  const thinkingScrollRef = useRef<HTMLDivElement | null>(null);
  const logScrollRef = useRef<HTMLDivElement | null>(null);

  const hasThinking = Boolean(trace && trace.thinkingText.length > 0);
  const defaultThinkingOpen = Boolean(
    trace && (trace.thinkingText.length > 0 || trace.stage === "thinking"),
  );
  const thinkingOpen =
    trace && thinkingManual && thinkingManual.turnId === trace.turnId
      ? thinkingManual.open
      : defaultThinkingOpen;

  useEffect(() => {
    if (isRunning && thinkingOpen && thinkingScrollRef.current) {
      thinkingScrollRef.current.scrollTop = thinkingScrollRef.current.scrollHeight;
    }
  }, [trace?.thinkingText, isRunning, thinkingOpen]);

  useEffect(() => {
    if (isRunning && logOpen && logScrollRef.current) {
      logScrollRef.current.scrollTop = logScrollRef.current.scrollHeight;
    }
  }, [trace?.events.length, isRunning, logOpen]);

  const copyTimerRef = useRef<number | null>(null);
  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const nodes = useMemo(
    () => (trace ? derivePipelineNodes(trace, isRunning) : []),
    [trace, isRunning],
  );

  const toolStats = useMemo(() => {
    if (!trace) return { total: 0, running: 0, ok: 0, err: 0, maxMs: 0 };
    let running = 0;
    let ok = 0;
    let err = 0;
    let maxMs = 0;
    for (const tc of trace.toolCalls) {
      if (tc.ok === undefined) running++;
      else if (tc.ok) ok++;
      else err++;
      if (typeof tc.durationMs === "number" && tc.durationMs > maxMs) {
        maxMs = tc.durationMs;
      }
    }
    return { total: trace.toolCalls.length, running, ok, err, maxMs };
  }, [trace]);

  const copyErrorTimerRef = useRef<number | null>(null);
  useEffect(() => {
    return () => {
      if (copyErrorTimerRef.current !== null) {
        window.clearTimeout(copyErrorTimerRef.current);
      }
    };
  }, []);

  const handleCopyError = async (raw: string) => {
    try {
      await navigator.clipboard.writeText(raw);
      setCopiedError(true);
      if (copyErrorTimerRef.current !== null) {
        window.clearTimeout(copyErrorTimerRef.current);
      }
      copyErrorTimerRef.current = window.setTimeout(() => setCopiedError(false), 1500);
    } catch {
      // clipboard API unavailable
    }
  };

  const handleCopyThinking = async () => {
    if (!trace?.thinkingText) return;
    try {
      await navigator.clipboard.writeText(trace.thinkingText);
      setCopiedThink(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => setCopiedThink(false), 1500);
    } catch {
      // clipboard API unavailable
    }
  };

  if (!trace) {
    return (
      <aside
        aria-label="Execution Trace"
        className="surface-card overflow-hidden flex flex-col animate-enter"
      >
        <div className="px-3.5 py-2.5 border-b border-[#e4e4e7] flex items-center justify-between gap-2 bg-white">
          <div className="flex items-center gap-2 min-w-0">
            <StatusDot stage="idle" isRunning={false} />
            <h2 className="text-[12.5px] font-semibold text-[#09090b] tracking-[-0.015em] truncate">
              Execution Trace
            </h2>
            <Badge tone="neutral" size="sm">
              Idle
            </Badge>
          </div>
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              className="btn-ghost btn-press h-6 w-6 inline-flex items-center justify-center shrink-0 cursor-pointer"
              aria-label="Close execution trace panel"
            >
              <CloseIcon className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
        <div className="px-3.5 py-6 text-center bg-[#fafafa]">
          <p className="text-[12px] text-[#71717a] leading-relaxed">
            Run a prompt to inspect live routing, thinking tokens, tool calls, and SSE events.
          </p>
        </div>
      </aside>
    );
  }

  const elapsed = isRunning ? liveElapsedSec : (trace.durationSec ?? liveElapsedSec);
  const stageLabel = deriveStageLabel(trace.stage);
  const stageTone = STAGE_BADGE_TONE[trace.stage];

  const hasExactTokens = typeof trace.tokensOut === "number" && Number.isFinite(trace.tokensOut);
  const estimatedThinkTokens =
    !hasExactTokens && trace.thinkingText.length > 0
      ? Math.max(1, Math.round(trace.thinkingText.length / 4))
      : null;
  const tokPerSec =
    hasExactTokens && elapsed > 0.2 ? Math.round((trace.tokensOut ?? 0) / elapsed) : null;

  const isWaitingFirstToken =
    isRunning &&
    !hasThinking &&
    (trace.stage === "routing" ||
      trace.stage === "loading" ||
      trace.stage === "planning" ||
      trace.stage === "thinking");

  const hasFooter =
    Boolean(trace.error) ||
    trace.filesWritten.length > 0 ||
    Boolean(trace.egress) ||
    Boolean(trace.memory);

  return (
    <aside
      aria-label="Execution Trace"
      className="surface-card overflow-hidden flex flex-col max-h-full animate-enter"
    >
      {/* 1. Header bar */}
      <div className="relative px-3.5 py-2.5 border-b border-[#e4e4e7] bg-white shrink-0">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <StatusDot stage={trace.stage} isRunning={isRunning} />
            <h2 className="text-[12.5px] font-semibold text-[#09090b] tracking-[-0.015em] truncate">
              Execution Trace
            </h2>
            <Badge
              tone={stageTone}
              size="sm"
              pulse={isRunning && stageTone === "blue"}
            >
              {stageLabel}
            </Badge>
          </div>
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              className="btn-ghost btn-press h-6 w-6 inline-flex items-center justify-center shrink-0 cursor-pointer"
              aria-label="Close execution trace panel"
            >
              <CloseIcon className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
        {isRunning && (
          <div
            aria-hidden="true"
            className="absolute left-0 right-0 bottom-0 h-[2px] animate-shimmer"
          />
        )}
      </div>

      {/* Scrollable middle sections */}
      <div className="flex-1 min-h-0 overflow-y-auto flex flex-col">
        {/* 2. 5-Stage Live Pipeline Rail */}
        <div className="px-3.5 py-3 bg-white">
          <div className="flex items-center" role="list" aria-label="Execution pipeline stages">
            {nodes.map((node, idx) => {
              const prevDone = idx > 0 && nodes[idx - 1].status === "done";
              const connectorActive =
                prevDone && (node.status === "done" || node.status === "active");
              return (
                <div
                  key={node.key}
                  role="listitem"
                  className={`flex items-center ${idx < nodes.length - 1 ? "flex-1" : "shrink-0"}`}
                >
                  <div className="flex flex-col items-center gap-1 shrink-0">
                    <span
                      className={`h-4 w-4 rounded-full flex items-center justify-center transition-all duration-200 ${
                        node.status === "active"
                          ? "bg-[#1d4ed8]/10 border border-[#1d4ed8] ring-2 ring-[#1d4ed8]/20"
                          : node.status === "done"
                            ? "bg-[#166534] border border-[#166534] text-white"
                            : node.status === "error"
                              ? "bg-[#fef2f2] border border-[#dc2626] text-[#991b1b]"
                              : node.status === "skipped"
                                ? "bg-transparent border border-dashed border-[#a1a1aa]"
                                : "bg-[#fafafa] border border-[#d4d4d8]"
                      }`}
                    >
                      {node.status === "active" && (
                        <span className="h-1.5 w-1.5 rounded-full bg-[#1d4ed8] animate-soft-pulse" />
                      )}
                      {node.status === "done" && <CheckIcon className="w-2.5 h-2.5" />}
                      {node.status === "error" && <CloseIcon className="w-2.5 h-2.5" />}
                    </span>
                    <span
                      className={`text-[10px] leading-none font-medium tracking-[-0.005em] ${
                        node.status === "active"
                          ? "text-[#1d4ed8]"
                          : node.status === "done"
                            ? "text-[#09090b]"
                            : node.status === "error"
                              ? "text-[#991b1b]"
                              : node.status === "skipped"
                                ? "text-[#a1a1aa]"
                                : "text-[#71717a]"
                      }`}
                    >
                      {node.label}
                    </span>
                  </div>

                  {idx < nodes.length - 1 && (
                    <div
                      aria-hidden="true"
                      className={`mx-1 h-[1.5px] flex-1 -mt-3.5 rounded-full transition-colors duration-200 ${
                        connectorActive ? "bg-[#166534]/70" : "bg-[#e4e4e7]"
                      }`}
                    />
                  )}
                </div>
              );
            })}
          </div>

          {/* Model meta row */}
          <div className="mt-2.5 pt-2 border-t border-[#f1f1f3] flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
              <span className="font-mono-data text-[11px] font-medium text-[#09090b] truncate">
                {trace.model || "selecting model…"}
              </span>
              {trace.role && (
                <span className="rounded bg-[#f1f1f3] border border-[#e4e4e7] px-1.5 py-[1px] font-mono-data text-[10px] text-[#52525b]">
                  {trace.role}
                </span>
              )}
              {typeof trace.vramGb === "number" && trace.vramGb > 0 && (
                <span className="font-mono-data text-[10px] text-[#71717a]">
                  {trace.vramGb.toFixed(1)} GB
                </span>
              )}
              {trace.agentMode && (
                <Badge tone="blue" size="sm">
                  agent
                </Badge>
              )}
            </div>
            <span className="font-mono-data text-[11px] font-medium text-[#27272a] shrink-0">
              {formatElapsed(elapsed)}
            </span>
          </div>
        </div>

        {/* 3. 3-Cell Live Counters Strip */}
        <div className="border-y border-[#e4e4e7] grid grid-cols-3 divide-x divide-[#e4e4e7] bg-[#fafafa] shrink-0">
          <div className="px-3 py-2">
            <div className="text-[10px] font-medium uppercase tracking-[0.04em] text-[#71717a]">
              Tools
            </div>
            <div className="mt-0.5 flex items-baseline gap-1.5 flex-wrap">
              <span className="font-mono-data text-[14px] font-semibold text-[#09090b] leading-none">
                {toolStats.total}
              </span>
              {toolStats.running > 0 ? (
                <span className="inline-flex items-center gap-1 font-mono-data text-[10px] text-[#1d4ed8]">
                  <span className="h-1.5 w-1.5 rounded-full bg-[#1d4ed8] animate-soft-pulse" />
                  {toolStats.running} run
                </span>
              ) : toolStats.total > 0 ? (
                <span className="font-mono-data text-[10px] text-[#52525b]">
                  {toolStats.ok > 0 && (
                    <span className="text-[#166534]">{toolStats.ok} ok</span>
                  )}
                  {toolStats.ok > 0 && toolStats.err > 0 && " · "}
                  {toolStats.err > 0 && (
                    <span className="text-[#991b1b]">{toolStats.err} err</span>
                  )}
                </span>
              ) : null}
            </div>
          </div>

          <div className="px-3 py-2">
            <div className="text-[10px] font-medium uppercase tracking-[0.04em] text-[#71717a]">
              Stage Step
            </div>
            <div className="mt-0.5 flex items-baseline gap-1.5">
              <span className="font-mono-data text-[14px] font-semibold text-[#09090b] leading-none">
                {trace.currentStep}/{trace.maxSteps}
              </span>
              <span className="font-mono-data text-[10px] text-[#71717a]">
                {trace.agentMode ? "loop" : "direct"}
              </span>
            </div>
          </div>

          <div className="px-3 py-2">
            <div className="text-[10px] font-medium uppercase tracking-[0.04em] text-[#71717a]">
              Tokens
            </div>
            <div className="mt-0.5 flex items-baseline gap-1.5 flex-wrap">
              <span className="font-mono-data text-[14px] font-semibold text-[#09090b] leading-none">
                {hasExactTokens
                  ? trace.tokensOut
                  : estimatedThinkTokens !== null
                    ? `~${estimatedThinkTokens}`
                    : "—"}
              </span>
              {tokPerSec !== null ? (
                <span className="font-mono-data text-[10px] text-[#52525b]">
                  {tokPerSec} t/s
                </span>
              ) : estimatedThinkTokens !== null ? (
                <span className="font-mono-data text-[10px] text-[#71717a]">est</span>
              ) : null}
            </div>
          </div>
        </div>

        {/* 4. Live Thinking Section */}
        <section className="px-3.5 py-2.5 border-b border-[#e4e4e7]">
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() =>
                setThinkingManual({ turnId: trace.turnId, open: !thinkingOpen })
              }
              className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.05em] text-[#52525b] hover:text-[#09090b] transition-colors cursor-pointer"
              aria-expanded={thinkingOpen}
            >
              {thinkingOpen ? (
                <ChevronDownIcon className="w-3 h-3" />
              ) : (
                <ChevronRightIcon className="w-3 h-3" />
              )}
              <span>Thinking</span>
              {trace.isThinkingOpen && isRunning && (
                <span className="ml-1 inline-flex items-center gap-1 rounded-full bg-[#eff6ff] border border-[#bfdbfe] px-1.5 py-[1px] font-mono-data text-[9.5px] font-medium normal-case tracking-normal text-[#1d4ed8]">
                  <span className="h-1.5 w-1.5 rounded-full bg-[#1d4ed8] animate-soft-pulse" />
                  streaming
                </span>
              )}
            </button>

            {hasThinking && (
              <button
                type="button"
                onClick={handleCopyThinking}
                className="btn-ghost btn-press px-1.5 py-0.5 text-[10.5px] inline-flex items-center gap-1 cursor-pointer"
                title="Copy thinking trace"
              >
                {copiedThink ? (
                  <>
                    <CheckIcon className="w-3 h-3 text-[#166534]" />
                    <span className="text-[#166534]">Copied</span>
                  </>
                ) : (
                  <>
                    <CopyIcon className="w-3 h-3" />
                    <span>Copy</span>
                  </>
                )}
              </button>
            )}
          </div>

          {thinkingOpen ? (
            <div className="mt-2 surface-ide overflow-hidden">
              <div className="px-2.5 py-1.5 bg-[#161920] border-b border-[#252a34] flex items-center justify-between gap-2">
                <span className="font-mono-data text-[9.5px] font-medium uppercase tracking-[0.07em] text-[#8b93a5]">
                  THINKING
                </span>
                <span className="font-mono-data text-[10px] text-[#8b93a5]">
                  {hasThinking ? `${trace.thinkingText.length} chars` : "real stream"}
                </span>
              </div>
              <div
                ref={thinkingScrollRef}
                className="px-2.5 py-2 max-h-[180px] overflow-y-auto font-mono-data text-[11px] leading-[1.5] text-[#cbd5e1] whitespace-pre-wrap break-words"
              >
                {hasThinking ? (
                  trace.thinkingText
                ) : isWaitingFirstToken ? (
                  <span className="text-[#8b93a5]">Waiting for first token…</span>
                ) : (
                  <span className="text-[#8b93a5]">
                    Thinking disabled or not emitted for this turn.
                  </span>
                )}
              </div>
            </div>
          ) : (
            <p className="mt-1 text-[11.5px] text-[#71717a]">
              {hasThinking
                ? `${trace.thinkingText.length} chars captured (click to expand)`
                : isWaitingFirstToken
                  ? "Waiting for first token…"
                  : "Thinking disabled or not emitted for this turn."}
            </p>
          )}
        </section>

        {/* 5. Tools Querying Section */}
        <section className="px-3.5 py-2.5 border-b border-[#e4e4e7]">
          <div className="flex items-center justify-between gap-2 mb-2">
            <span className="text-[11px] font-semibold uppercase tracking-[0.05em] text-[#52525b]">
              Tools
            </span>
            <Badge
              tone={
                toolStats.running > 0
                  ? "blue"
                  : toolStats.err > 0
                    ? toolStats.ok > 0
                      ? "yellow"
                      : "red"
                    : "neutral"
              }
              size="sm"
              pulse={toolStats.running > 0}
            >
              {toolStats.err > 0 && toolStats.ok > 0
                ? `${toolStats.ok} ok · ${toolStats.err} err`
                : `${toolStats.total} queried`}
            </Badge>
          </div>

          {trace.toolCalls.length === 0 ? (
            <p className="text-[11.5px] text-[#71717a]">
              {trace.agentMode
                ? "No tools called yet."
                : trace.kbCitations && trace.kbCitations.length > 0
                  ? "Pre-flight KB overview + hybrid retrieval (full tool loop in Agent mode)."
                  : "Direct chat (tools run in Agent mode)."}
            </p>
          ) : (
            <div className="space-y-1.5">
              {trace.toolCalls.map((tc) => (
                <ToolCallRow
                  key={tc.id}
                  call={tc}
                  maxDurationMs={toolStats.maxMs}
                />
              ))}
            </div>
          )}
        </section>

        {/* 5.5. KB Hits Section */}
        {trace.kbCitations !== undefined &&
          (() => {
            const kbHits = trace.kbCitations;
            const kbCount = kbHits.length;
            return (
              <section className="px-3.5 py-2.5 border-b border-[#e4e4e7]">
                <div className="flex items-center justify-between gap-2 mb-2">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className="text-[11px] font-semibold uppercase tracking-[0.05em] text-[#52525b]">
                      KB HITS
                    </span>
                    {trace.kbSearchMode && (
                      <span className="rounded bg-[#f1f1f3] border border-[#e4e4e7] px-1.5 py-[1px] font-mono-data text-[9.5px] text-[#52525b] truncate">
                        {trace.kbSearchMode}
                      </span>
                    )}
                  </div>
                  <Badge tone={kbCount > 0 ? "green" : "neutral"} size="sm">
                    {kbCount} hits
                  </Badge>
                </div>

                {kbCount === 0 ? (
                  <p className="text-[11.5px] text-[#71717a]">No KB hits</p>
                ) : (
                  <div className="space-y-1.5">
                    {kbHits.map((cit) => {
                      const label = cit.filename || cit.document_id;
                      const pageLabel = `p.${cit.page_no ?? 1}`;
                      const scoreLabel =
                        typeof cit.score === "number" && Number.isFinite(cit.score)
                          ? cit.score.toFixed(3)
                          : null;
                      const rowContent = (
                        <>
                          <div className="min-w-0 flex-1 flex items-center gap-1.5">
                            <FileTextIcon className="w-3 h-3 text-[#52525b] shrink-0" />
                            <span className="font-mono-data text-[11px] font-medium text-[#09090b] truncate">
                              {label}
                            </span>
                            <span className="font-mono-data text-[10px] text-[#71717a] shrink-0">
                              {pageLabel}
                            </span>
                            {cit.department && (
                              <span className="rounded bg-[#f4f4f5] border border-[#e4e4e7] px-1 py-[0.5px] font-mono-data text-[9.5px] text-[#52525b] shrink-0 truncate max-w-[90px]">
                                {cit.department}
                              </span>
                            )}
                          </div>
                          {scoreLabel !== null && (
                            <span className="font-mono-data tabular-nums text-[10.5px] text-[#52525b] shrink-0">
                              {scoreLabel}
                            </span>
                          )}
                        </>
                      );

                      if (onSelectCitation) {
                        return (
                          <button
                            key={`${cit.document_id}:${cit.chunk_id}`}
                            type="button"
                            onClick={() => onSelectCitation(cit)}
                            className="w-full rounded-lg border border-[#e4e4e7] bg-white px-2.5 py-1.5 text-left flex items-center justify-between gap-2 hover:bg-[#fafafa] hover:border-[#d4d4d8] transition-colors cursor-pointer"
                            title={`Inspect ${label} (${pageLabel})`}
                          >
                            {rowContent}
                          </button>
                        );
                      }

                      return (
                        <div
                          key={`${cit.document_id}:${cit.chunk_id}`}
                          className="w-full rounded-lg border border-[#e4e4e7] bg-white px-2.5 py-1.5 flex items-center justify-between gap-2"
                        >
                          {rowContent}
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            );
          })()}

        {/* 6. Chronological Process Log */}
        <section className="px-3.5 py-2.5">
          <button
            type="button"
            onClick={() => setLogOpen((prev) => !prev)}
            className="w-full flex items-center justify-between gap-2 text-[11px] font-semibold uppercase tracking-[0.05em] text-[#52525b] hover:text-[#09090b] transition-colors cursor-pointer"
            aria-expanded={logOpen}
          >
            <span className="flex items-center gap-1.5">
              {logOpen ? (
                <ChevronDownIcon className="w-3 h-3" />
              ) : (
                <ChevronRightIcon className="w-3 h-3" />
              )}
              <span>Process Log</span>
            </span>
            <span className="font-mono-data text-[10.5px] font-normal text-[#71717a] normal-case tracking-normal">
              {trace.events.length} events
            </span>
          </button>

          {logOpen && (
            <div
              ref={logScrollRef}
              className="mt-2 surface-ide px-2.5 py-2 max-h-[180px] overflow-y-auto space-y-1"
            >
              {trace.events.length === 0 ? (
                <div className="font-mono-data text-[11px] text-[#8b93a5]">
                  No stream events yet.
                </div>
              ) : (
                trace.events.map((ev) => (
                  <div
                    key={ev.id}
                    className="flex items-start gap-2 font-mono-data text-[10.5px] leading-[1.45]"
                  >
                    <span className="text-[#8b93a5] shrink-0 w-[44px] text-right">
                      {formatOffset(ev.atSec)}
                    </span>
                    <span
                      aria-hidden="true"
                      className={`mt-[5px] h-1.5 w-1.5 shrink-0 rounded-full ${EVENT_DOT_COLOR[ev.tone]}`}
                    />
                    <span className="text-[#e4e7ec] shrink-0 font-medium">{ev.event}</span>
                    <span
                      title={ev.summary}
                      className="text-[#8b93a5] min-w-0 break-words flex-1 line-clamp-3"
                    >
                      {ev.summary}
                    </span>
                  </div>
                ))
              )}
            </div>
          )}
        </section>
      </div>

      {/* 7. Footer Strip (only real data) */}
      {hasFooter && (
        <div className="px-3.5 py-2.5 border-t border-[#e4e4e7] bg-[#fafafa] space-y-2 shrink-0">
          {trace.error &&
            (() => {
              const formatted = formatRunError(trace.error);
              const hasPartialProgress =
                trace.stage === "error" && (toolStats.ok > 0 || trace.filesWritten.length > 0);
              return (
                <div className="space-y-1.5">
                  {hasPartialProgress && (
                    <div className="rounded-md border border-[#fde68a] bg-[#fffbeb] px-2.5 py-1.5 text-[11px] text-[#92400e] space-y-1">
                      <div className="font-semibold">Partial progress saved before error</div>
                      <div className="text-[10.5px]">
                        {toolStats.ok > 0 && (
                          <span>
                            {toolStats.ok} completed {toolStats.ok === 1 ? "tool call" : "tool calls"}
                          </span>
                        )}
                        {toolStats.ok > 0 && trace.filesWritten.length > 0 && " · "}
                        {trace.filesWritten.length > 0 && (
                          <span>
                            {trace.filesWritten.length}{" "}
                            {trace.filesWritten.length === 1 ? "file" : "files"} saved
                          </span>
                        )}
                      </div>
                    </div>
                  )}
                  <div
                    role="alert"
                    className="rounded-md border border-[#fecaca] bg-[#fef2f2] px-2.5 py-2 text-[11.5px] text-[#991b1b] space-y-1.5"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="font-semibold leading-snug">{formatted.title}</div>
                        <p className="mt-0.5 text-[11px] leading-snug text-[#991b1b]/90">
                          {formatted.summary}
                        </p>
                      </div>
                      {onRetry && !isRunning && (
                        <button
                          type="button"
                          onClick={onRetry}
                          className="btn-press shrink-0 rounded border border-[#fecaca] bg-white px-2 py-0.5 text-[10.5px] font-medium text-[#991b1b] hover:bg-[#fee2e2] cursor-pointer"
                        >
                          Retry
                        </button>
                      )}
                    </div>
                    {formatted.details && (
                      <details className="rounded border border-[#fecaca]/80 bg-white/70">
                        <summary className="cursor-pointer select-none px-2 py-1 text-[10.5px] font-medium text-[#991b1b]/90 hover:text-[#991b1b]">
                          Technical details
                        </summary>
                        <div className="border-t border-[#fecaca]/60 px-2 py-1.5 space-y-1.5">
                          <div className="flex justify-end">
                            <button
                              type="button"
                              onClick={() => void handleCopyError(formatted.details!)}
                              className="btn-press inline-flex items-center gap-1 rounded border border-[#fecaca] bg-white px-1.5 py-0.5 text-[10px] font-medium text-[#991b1b] hover:bg-[#fef2f2] cursor-pointer"
                            >
                              {copiedError ? (
                                <>
                                  <CheckIcon className="w-2.5 h-2.5 text-[#166534]" />
                                  <span className="text-[#166534]">Copied</span>
                                </>
                              ) : (
                                <>
                                  <CopyIcon className="w-2.5 h-2.5" />
                                  <span>Copy</span>
                                </>
                              )}
                            </button>
                          </div>
                          <pre className="font-mono-data text-[10px] leading-[1.4] text-[#7f1d1d] whitespace-pre-wrap break-all max-h-[120px] overflow-y-auto">
                            {formatted.details}
                          </pre>
                        </div>
                      </details>
                    )}
                  </div>
                </div>
              );
            })()}

          {trace.filesWritten.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {trace.filesWritten.map((path) => (
                <span
                  key={path}
                  title={path}
                  className="inline-flex items-center gap-1 rounded-md border border-[#e4e4e7] bg-white px-2 py-[2px] font-mono-data text-[10.5px] text-[#27272a] max-w-full"
                >
                  <FileTextIcon className="w-3 h-3 text-[#52525b] shrink-0" />
                  <span className="truncate">{basename(path)}</span>
                </span>
              ))}
            </div>
          )}

          {trace.memory &&
            (() => {
              const mem = trace.memory;
              const pctRaw = Number.isFinite(mem.utilization_pct) ? mem.utilization_pct : 0;
              const pctClamped = Math.max(0, Math.min(100, pctRaw));
              const pctLabel = Number.isInteger(pctRaw) ? String(pctRaw) : pctRaw.toFixed(1);
              const tierShort = formatTierShort(mem.tier);
              return (
                <div className="space-y-1.5" aria-label="Context memory usage">
                  <div className="flex items-center justify-between gap-2 text-[10.5px]">
                    <span className="font-medium uppercase tracking-[0.04em] text-[#71717a]">
                      Context Memory
                    </span>
                    <span className="font-mono-data tabular-nums text-[#27272a]">
                      {mem.tokens_after}/{mem.budget_tokens} tok ({pctLabel}%)
                    </span>
                  </div>
                  <div className="h-[4px] w-full overflow-hidden rounded-full bg-[#e4e4e7]">
                    <div
                      className={`h-full rounded-full transition-all duration-300 ${memoryBarColor(pctRaw)}`}
                      style={{
                        width: `${Math.max(mem.tokens_after > 0 ? 2 : 0, pctClamped)}%`,
                      }}
                    />
                  </div>
                  {(tierShort || mem.pinned_facts_count > 0) && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      {tierShort && (
                        <Badge tone={tierBadgeTone(mem.tier)} size="sm">
                          <span className="font-mono-data">{tierShort}</span>
                        </Badge>
                      )}
                      {mem.pinned_facts_count > 0 && (
                        <Badge tone="neutral" size="sm">
                          <span className="font-mono-data">
                            {mem.pinned_facts_count} pinned
                          </span>
                        </Badge>
                      )}
                    </div>
                  )}
                </div>
              );
            })()}

          {trace.egress && (
            <div className="flex items-center gap-1.5 flex-wrap">
              <Badge
                tone={trace.egress.external_calls === 0 ? "green" : "red"}
                size="sm"
              >
                <span className="font-mono-data">{trace.egress.external_calls} ext</span>
              </Badge>
              <Badge tone="neutral" size="sm">
                <span className="font-mono-data">{trace.egress.allowed_local_calls} local</span>
              </Badge>
              {trace.egress.blocked_attempts > 0 && (
                <Badge tone="yellow" size="sm">
                  <span className="font-mono-data">{trace.egress.blocked_attempts} blocked</span>
                </Badge>
              )}
            </div>
          )}
        </div>
      )}
    </aside>
  );
}
