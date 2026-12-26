import type { KbCitation, MemoryStatusEvent, ToolCallTrace } from "./api";

export type RunStage =
  | "idle"
  | "routing"
  | "loading"
  | "planning"
  | "thinking"
  | "tools"
  | "streaming"
  | "done"
  | "stopped"
  | "error";

export interface TraceEventEntry {
  id: string;
  atSec: number; // seconds since task started (tabular-nums)
  event: string; // real SSE event name
  summary: string; // concise real detail
  tone: "neutral" | "blue" | "green" | "yellow" | "red";
}

export interface RunEgressSnapshot {
  external_calls: number;
  allowed_local_calls: number;
  blocked_attempts: number;
}

export interface RunTrace {
  taskId?: string;
  turnId: string;
  promptPreview: string;
  agentMode: boolean;
  mode: string;
  stage: RunStage;
  model?: string;
  role?: string;
  vramGb?: number;
  currentStep: number;
  maxSteps: number;
  startedAtMs: number;
  firstTokenAtMs?: number;
  durationSec?: number;
  loadDurationMs?: number;
  promptEvalMs?: number;
  evalDurationMs?: number;
  decodeTokPerSec?: number;
  tokensOut?: number;
  thinkingText: string;
  isThinkingOpen: boolean;
  toolCalls: ToolCallTrace[];
  filesWritten: string[];
  egress?: RunEgressSnapshot;
  memory?: MemoryStatusEvent;
  kbCitations?: KbCitation[];
  kbSearchMode?: string;
  error?: string;
  events: TraceEventEntry[];
}

export interface ThinkingParseResult {
  thinking: string;
  answer: string;
  isThinkingOpen: boolean;
}

const OPEN_TAG = "<think>";
const CLOSE_TAG = "</think>";

/**
 * Returns the length of the longest suffix of `text` that is a proper
 * prefix of `tag` (case-insensitive). Used to avoid flickering partial
 * `<think>` / `</think>` tags during live token streaming.
 */
function partialTagSuffixLength(text: string, tag: string): number {
  const maxCheck = Math.min(text.length, tag.length - 1);
  if (maxCheck <= 0) return 0;
  const tail = text.slice(-maxCheck).toLowerCase();
  for (let len = maxCheck; len >= 1; len--) {
    if (tail.endsWith(tag.slice(0, len))) {
      return len;
    }
  }
  return 0;
}

/**
 * Splits raw streamed model output into extracted `<think>...</think>`
 * reasoning and the visible answer. Handles multiple blocks, unclosed
 * live `<think>` blocks, and trailing partial tags safely.
 */
export function splitThinkingContent(raw: string): ThinkingParseResult {
  if (!raw) {
    return { thinking: "", answer: "", isThinkingOpen: false };
  }

  const lower = raw.toLowerCase();
  if (!lower.includes(OPEN_TAG)) {
    const partialLen = partialTagSuffixLength(raw, OPEN_TAG);
    return {
      thinking: "",
      answer: partialLen > 0 ? raw.slice(0, -partialLen) : raw,
      isThinkingOpen: false,
    };
  }

  const thinkingParts: string[] = [];
  const answerParts: string[] = [];
  let cursor = 0;
  let isThinkingOpen = false;
  let hadClosedThink = false;

  while (cursor < raw.length) {
    const openIdx = lower.indexOf(OPEN_TAG, cursor);
    if (openIdx === -1) {
      let rest = raw.slice(cursor);
      const partialLen = partialTagSuffixLength(rest, OPEN_TAG);
      if (partialLen > 0) {
        rest = rest.slice(0, -partialLen);
      }
      if (hadClosedThink && answerParts.length === 0) {
        rest = rest.replace(/^\s+/, "");
      }
      answerParts.push(rest);
      break;
    }

    if (openIdx > cursor) {
      let before = raw.slice(cursor, openIdx);
      if (hadClosedThink && answerParts.length === 0) {
        before = before.replace(/^\s+/, "");
      }
      answerParts.push(before);
    }

    const contentStart = openIdx + OPEN_TAG.length;
    const closeIdx = lower.indexOf(CLOSE_TAG, contentStart);

    if (closeIdx === -1) {
      let liveThink = raw.slice(contentStart);
      const partialCloseLen = partialTagSuffixLength(liveThink, CLOSE_TAG);
      if (partialCloseLen > 0) {
        liveThink = liveThink.slice(0, -partialCloseLen);
      }
      const trimmed = liveThink.replace(/^\n+/, "");
      if (trimmed.length > 0) {
        thinkingParts.push(trimmed);
      }
      isThinkingOpen = true;
      break;
    }

    const block = raw.slice(contentStart, closeIdx).trim();
    if (block.length > 0) {
      thinkingParts.push(block);
    }
    hadClosedThink = true;
    cursor = closeIdx + CLOSE_TAG.length;
  }

  return {
    thinking: thinkingParts.join("\n\n"),
    answer: answerParts.join(""),
    isThinkingOpen,
  };
}

export function deriveStageLabel(stage: RunStage): string {
  switch (stage) {
    case "routing":
      return "Routing";
    case "loading":
      return "Loading model";
    case "planning":
      return "Planning";
    case "thinking":
      return "Thinking";
    case "tools":
      return "Querying tools";
    case "streaming":
      return "Streaming";
    case "done":
      return "Completed";
    case "stopped":
      return "Stopped";
    case "error":
      return "Error";
    case "idle":
    default:
      return "Idle";
  }
}
