import type {
  ArtifactItem,
  AuditResponse,
  AuthMeResponse,
  CompactionResult,
  ConversationDetail,
  ConversationSummary,
  HealthResponse,
  KbCitation,
  KbDocument,
  KbIngestJob,
  KbPickFolderResponse,
  KbStats,
  LoginResponse,
  MemoryFact,
  MemoryFactCategory,
  MemoryStats,
  ModelsStatus,
  NetworkStatus,
  StreamEvent,
  TaskEvent,
  TaskMode,
  TaskResponse,
  UserRole,
  WorkerPayload,
  WorkerResponse,
  WorkspaceFileResponse,
  WorkspaceInfo,
  WorkspacePickResponse,
  BrowseFoldersResponse,
  WorkspaceSearchResponse,
  WorkspaceTreeResponse,
  WorkspaceUndoResponse,
  WorkspaceWriteResponse,
} from "../types/api";

const STORAGE_KEY_API = "localcodex.apiBaseUrl";

export const MAX_CLIENT_UPLOAD_BYTES = 50 * 1024 * 1024;
export const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;

export interface OcrPageRecord {
  ocr_doc_id?: string;
  page_no: number;
  route_tier?: string;
  engine?: string;
  model_id?: string;
  quality?: number;
  qa_passed?: boolean;
  escalated?: boolean;
  retries?: number;
  latency_ms?: number;
  tokens_out?: number;
  text_markdown?: string;
  text?: string;
  tags?: string[];
  tags_json?: string;
  tile_refs?: unknown[];
  tile_refs_json?: string;
  review_status?: "auto_pass" | "quarantined" | "approved" | "rejected" | string;
  reviewed_by?: string | null;
  reviewed_at?: number | string | null;
  [key: string]: unknown;
}

export interface OcrJobRecord {
  job_id: string;
  ocr_doc_id: string;
  status:
    | "queued"
    | "running"
    | "completed"
    | "needs_review"
    | "failed"
    | "cancelled"
    | string;
  filename?: string;
  total_pages: number;
  processed_pages: number;
  quarantined_pages: number;
  failed_pages: number;
  truncated?: boolean;
  error?: string | null;
  created_at_ms?: number;
  updated_at_ms?: number;
  result?: Record<string, unknown> | null;
  [key: string]: unknown;
}

export interface OcrDocumentRecord {
  ocr_doc_id?: string;
  blob_sha256?: string;
  filename?: string;
  page_count?: number;
  total_pages?: number;
  status?: string;
  department?: string;
  classification?: string;
  allowed_roles?: string[];
  created_by?: string;
  created_at?: number | string;
  updated_at?: number | string;
  truncated?: boolean;
  error_json?: string | null;
  document?: Record<string, unknown>;
  pages?: OcrPageRecord[];
  [key: string]: unknown;
}

export interface OcrReviewItem {
  ocr_doc_id: string;
  page_no: number;
  filename?: string;
  department?: string;
  classification?: string;
  route_tier?: string;
  engine?: string;
  model_id?: string;
  quality?: number;
  qa_passed?: boolean;
  escalated?: boolean;
  retries?: number;
  text_markdown?: string;
  text?: string;
  tags?: string[];
  tags_json?: string;
  review_status?: string;
  review_reason?: string;
  reason?: string;
  reviewed_by?: string | null;
  reviewed_at?: number | string | null;
  [key: string]: unknown;
}

export type AuditEventWithTimestamp = AuditResponse["events"][number] & {
  timestamp_ms?: number;
};

export interface AuditResponseWithHealth extends Omit<AuditResponse, "events"> {
  events: AuditEventWithTimestamp[];
  audit_write_error?: string | null;
}

export interface HealthResponseWithAudit extends HealthResponse {
  audit_write_error?: string | null;
}

function detectDefaultBaseUrl(): string {
  if (typeof window !== "undefined") {
    const win = window as unknown as { LOCALCODEX_API_URL?: string };
    if (win.LOCALCODEX_API_URL) {
      return win.LOCALCODEX_API_URL;
    }
    const saved = window.localStorage.getItem(STORAGE_KEY_API);
    if (saved) {
      return saved;
    }
  }
  return "http://127.0.0.1:8080";
}

let baseUrl = normalizeBaseUrl(detectDefaultBaseUrl());

function normalizeBaseUrl(url: string): string {
  return String(url || "").trim().replace(/\/+$/, "");
}

export function isLoopbackOrPrivateUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    const host = parsed.hostname;
    if (
      host === "127.0.0.1" ||
      host === "localhost" ||
      host === "::1" ||
      host === "[::1]"
    ) {
      return true;
    }
    return (
      host.startsWith("10.") ||
      host.startsWith("192.168.") ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host)
    );
  } catch {
    return false;
  }
}

export function setApiBaseUrl(url: string): void {
  const normalized = normalizeBaseUrl(url);
  baseUrl = normalized;
  if (typeof window !== "undefined") {
    window.localStorage.setItem(STORAGE_KEY_API, normalized);
  }
}

export function getApiBaseUrl(): string {
  return baseUrl;
}

interface RequestOptions {
  method?: "GET" | "POST" | "DELETE";
  token?: string | null;
  body?: unknown;
  rawText?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
}

let onUnauthorized: (() => void) | null = null;

export function setUnauthorizedHandler(handler: (() => void) | null): void {
  onUnauthorized = handler;
}

function handleUnauthorizedIfNeeded(status: number, hadToken: boolean): void {
  if (status === 401 && hadToken && onUnauthorized) {
    onUnauthorized();
  }
}

async function request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  const {
    method = "GET",
    token = null,
    body = null,
    rawText = false,
    signal,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  } = opts;
  const headers: Record<string, string> = {};
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  if (body !== null && body !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const onAbort = () => controller.abort();

  if (signal) {
    if (signal.aborted) {
      controller.abort();
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  }
  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
  }

  let response: Response;
  try {
    response = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: body !== null && body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
  } catch (err) {
    if (timedOut) {
      const timeoutErr = new Error(
        `Request timed out after ${Math.round(timeoutMs / 1000)}s`,
      ) as Error & { status?: number };
      timeoutErr.status = 504;
      throw timeoutErr;
    }
    throw err;
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
    if (signal) {
      signal.removeEventListener("abort", onAbort);
    }
  }

  if (!response.ok) {
    let detail = `HTTP ${response.status}`;
    try {
      const text = await response.text();
      if (text) {
        try {
          const parsed = JSON.parse(text) as {
            detail?: string;
            error?: string;
            message?: string;
            reason?: string;
          };
          detail = parsed.detail || parsed.error || parsed.message || parsed.reason || detail;
        } catch {
          detail = text.slice(0, 240);
        }
      }
    } catch {
      // keep HTTP status fallback
    }
    handleUnauthorizedIfNeeded(response.status, Boolean(token));
    const err = new Error(detail) as Error & { status?: number };
    err.status = response.status;
    throw err;
  }

  if (rawText) {
    return (await response.text()) as T;
  }
  return (await response.json()) as T;
}

export function getHealth(): Promise<HealthResponseWithAudit> {
  return request<HealthResponseWithAudit>("/api/health");
}

export function login(
  username: string,
  role: UserRole,
  password?: string,
): Promise<LoginResponse> {
  const body: { username: string; role: UserRole; password?: string } = {
    username,
    role,
  };
  if (password !== undefined && password !== "") {
    body.password = password;
  }
  return request<LoginResponse>("/api/auth/login", {
    method: "POST",
    body,
  });
}

export async function logout(token?: string | null): Promise<void> {
  const headers: Record<string, string> = {};
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  try {
    await fetch(`${baseUrl}/api/auth/logout`, {
      method: "POST",
      headers,
    });
  } catch {
    // best-effort logout; ignore network errors or already-expired tokens
  }
}

export function getMe(token: string): Promise<AuthMeResponse> {
  return request<AuthMeResponse>("/api/auth/me", {
    method: "GET",
    token,
  });
}

export interface InstalledOllamaModel {
  name: string;
  model?: string;
  size?: number;
  details?: {
    family?: string;
    parameter_size?: string;
    quantization_level?: string;
  };
}

export interface RunningOllamaModel {
  name: string;
  model?: string;
  size?: number;
  size_vram?: number;
}

export interface InstalledModelsResponse {
  ollama_reachable: boolean;
  installed: InstalledOllamaModel[];
  running: RunningOllamaModel[];
}

export function getModels(): Promise<ModelsStatus> {
  return request<ModelsStatus>("/api/models");
}

export function getInstalledModels(): Promise<InstalledModelsResponse> {
  return request<InstalledModelsResponse>("/api/models/installed");
}

export function getNetworkStatus(): Promise<NetworkStatus> {
  return request<NetworkStatus>("/api/network/status");
}

export function createTask(
  token: string,
  payload: {
    prompt: string;
    has_image_or_pdf?: boolean;
    mode?: TaskMode;
    images?: string[];
  },
): Promise<TaskResponse> {
  const images = payload.images ?? [];
  return request<TaskResponse>("/api/tasks", {
    method: "POST",
    token,
    body: {
      prompt: payload.prompt,
      has_image_or_pdf: Boolean(payload.has_image_or_pdf) || images.length > 0,
      mode: payload.mode || "request_review",
      images,
    },
  });
}

export function approveTask(
  token: string,
  taskId: string,
  approved: boolean,
): Promise<TaskResponse> {
  return request<TaskResponse>(
    `/api/tasks/${encodeURIComponent(taskId)}/approve`,
    {
      method: "POST",
      token,
      body: { approved: Boolean(approved) },
    },
  );
}

export async function getTaskEvents(
  token: string,
  taskId: string,
): Promise<TaskEvent[]> {
  const text = await request<string>(
    `/api/tasks/${encodeURIComponent(taskId)}/events`,
    { method: "GET", token, rawText: true },
  );

  const events: TaskEvent[] = [];
  for (const line of String(text).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) continue;
    const payload = trimmed.slice(5).trim();
    if (!payload) continue;
    try {
      events.push(JSON.parse(payload) as TaskEvent);
    } catch {
      events.push({ type: "raw", payload });
    }
  }
  return events;
}

export function getAuditEvents(token: string): Promise<AuditResponseWithHealth> {
  return request<AuditResponseWithHealth>("/api/audit/events", { method: "GET", token });
}

export function getComplianceReport(
  token: string,
): Promise<{ report: Record<string, unknown>; report_sha256: string }> {
  return request("/api/compliance/report", { method: "GET", token });
}

export function runWorker(
  token: string,
  payload: WorkerPayload & { approved?: boolean; confirm_approval?: boolean },
  opts?: { timeoutMs?: number },
): Promise<WorkerResponse> {
  const body: Record<string, unknown> = {
    worker: payload.worker,
    action: payload.action,
    args: payload.args,
  };
  if (payload.approved !== undefined) {
    body.approved = payload.approved;
  }
  if (payload.confirm_approval !== undefined) {
    body.confirm_approval = payload.confirm_approval;
  }
  return request<WorkerResponse>("/api/workers/run", {
    method: "POST",
    token,
    body,
    timeoutMs: opts?.timeoutMs,
  });
}

export function cancelTask(
  token: string,
  taskId: string,
): Promise<{ task_id: string; cancelled: boolean }> {
  return request(`/api/tasks/${encodeURIComponent(taskId)}/cancel`, {
    method: "POST",
    token,
  });
}

export function listArtifacts(
  token: string,
): Promise<{ artifacts: ArtifactItem[] }> {
  return request("/api/artifacts", { method: "GET", token });
}

export async function downloadArtifact(
  token: string,
  artifactPath: string,
  filename: string,
): Promise<void> {
  const response = await fetch(
    `${baseUrl}/api/artifacts/download?path=${encodeURIComponent(artifactPath)}`,
    {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
    },
  );
  if (!response.ok) {
    handleUnauthorizedIfNeeded(response.status, Boolean(token));
    throw new Error(`Download failed (HTTP ${response.status})`);
  }
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

export function undoTask(
  token: string,
  taskId: string,
): Promise<{ task_id: string; removed: string[] }> {
  return request(`/api/tasks/${encodeURIComponent(taskId)}/undo`, {
    method: "POST",
    token,
  });
}

export async function streamAgentRun(
  token: string,
  payload: {
    prompt: string;
    mode?: TaskMode;
    conversation_id?: string;
    use_kb?: boolean;
    kb_department?: string;
    document_ids?: string[];
  },
  onEvent: (event: StreamEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const bodyPayload: {
    prompt: string;
    mode: TaskMode;
    conversation_id?: string;
    use_kb?: boolean;
    kb_department?: string;
    document_ids?: string[];
  } = {
    prompt: payload.prompt,
    mode: payload.mode || "sandbox_auto",
  };
  if (payload.conversation_id) {
    bodyPayload.conversation_id = payload.conversation_id;
  }
  if (payload.use_kb !== undefined) {
    bodyPayload.use_kb = payload.use_kb;
  }
  if (payload.kb_department !== undefined && payload.kb_department !== "") {
    bodyPayload.kb_department = payload.kb_department;
  }
  if (payload.document_ids !== undefined) {
    bodyPayload.document_ids = payload.document_ids;
  }

  const response = await fetch(`${baseUrl}/api/agent/run`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(bodyPayload),
    signal,
  });

  if (!response.ok || !response.body) {
    handleUnauthorizedIfNeeded(response.status, Boolean(token));
    let detail = `HTTP ${response.status}`;
    try {
      const text = await response.text();
      if (text) detail = text.slice(0, 200);
    } catch {
      // keep status
    }
    throw new Error(detail);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      const raw = trimmed.slice(5).trim();
      if (!raw) continue;
      try {
        onEvent(JSON.parse(raw) as StreamEvent);
      } catch {
        // ignore partial lines
      }
    }
  }
}

export async function streamChat(
  token: string,
  payload: {
    prompt: string;
    conversation_id: string;
    images?: string[];
    has_image_or_pdf?: boolean;
    use_kb?: boolean;
    kb_department?: string;
    document_ids?: string[];
  },
  onEvent: (event: StreamEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const images = payload.images ?? [];
  const bodyPayload: {
    prompt: string;
    conversation_id: string;
    images: string[];
    has_image_or_pdf: boolean;
    use_kb?: boolean;
    kb_department?: string;
    document_ids?: string[];
  } = {
    prompt: payload.prompt,
    conversation_id: payload.conversation_id,
    images,
    has_image_or_pdf: Boolean(payload.has_image_or_pdf) || images.length > 0,
  };
  if (payload.use_kb !== undefined) {
    bodyPayload.use_kb = payload.use_kb;
  }
  if (payload.kb_department !== undefined && payload.kb_department !== "") {
    bodyPayload.kb_department = payload.kb_department;
  }
  if (payload.document_ids !== undefined) {
    bodyPayload.document_ids = payload.document_ids;
  }
  const response = await fetch(`${baseUrl}/api/chat/stream`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(bodyPayload),
    signal,
  });

  if (!response.ok || !response.body) {
    handleUnauthorizedIfNeeded(response.status, Boolean(token));
    let detail = `HTTP ${response.status}`;
    try {
      const text = await response.text();
      if (text) detail = text.slice(0, 200);
    } catch {
      // keep status
    }
    throw new Error(detail);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      const raw = trimmed.slice(5).trim();
      if (!raw) continue;
      try {
        onEvent(JSON.parse(raw) as StreamEvent);
      } catch {
        // ignore partial lines
      }
    }
  }
}

export function listConversations(
  token: string,
): Promise<{ conversations: ConversationSummary[] }> {
  return request<{ conversations: ConversationSummary[] }>("/api/conversations", {
    method: "GET",
    token,
  });
}

export function getConversation(
  token: string,
  id: string,
): Promise<ConversationDetail> {
  return request<ConversationDetail>(
    `/api/conversations/${encodeURIComponent(id)}`,
    { method: "GET", token },
  );
}

export function renameConversation(
  token: string,
  id: string,
  title: string,
): Promise<{ id: string; title: string }> {
  return request<{ id: string; title: string }>(
    `/api/conversations/${encodeURIComponent(id)}/rename`,
    {
      method: "POST",
      token,
      body: { title },
    },
  );
}

export function compactConversation(
  token: string,
  id: string,
): Promise<CompactionResult> {
  return request<CompactionResult>(
    `/api/conversations/${encodeURIComponent(id)}/compact`,
    {
      method: "POST",
      token,
    },
  );
}

export function deleteConversation(
  token: string,
  id: string,
): Promise<{ id: string; deleted: boolean }> {
  return request<{ id: string; deleted: boolean }>(
    `/api/conversations/${encodeURIComponent(id)}`,
    {
      method: "DELETE",
      token,
    },
  );
}

export function listMemoryFacts(
  token: string,
): Promise<{ facts: MemoryFact[] }> {
  return request<{ facts: MemoryFact[] }>("/api/memory/facts", {
    method: "GET",
    token,
  });
}

export function addMemoryFact(
  token: string,
  content: string,
  category: MemoryFactCategory,
): Promise<MemoryFact> {
  return request<MemoryFact>("/api/memory/facts", {
    method: "POST",
    token,
    body: { content, category },
  });
}

export function deleteMemoryFact(
  token: string,
  id: string,
): Promise<{ id: string; deleted: boolean }> {
  return request<{ id: string; deleted: boolean }>(
    `/api/memory/facts/${encodeURIComponent(id)}`,
    {
      method: "DELETE",
      token,
    },
  );
}

export function getMemoryStats(token: string): Promise<MemoryStats> {
  return request<MemoryStats>("/api/memory/stats", {
    method: "GET",
    token,
  });
}

function resolveToken(explicit?: string | null): string | null {
  if (explicit) return explicit;
  if (typeof window !== "undefined") {
    try {
      const raw = window.sessionStorage.getItem("localcodex.session");
      if (raw) {
        const parsed = JSON.parse(raw) as { token?: string };
        if (parsed.token) return parsed.token;
      }
    } catch {
      // ignore corrupt session storage
    }
  }
  return null;
}

export function getWorkspace(token?: string): Promise<WorkspaceInfo> {
  return request<WorkspaceInfo>("/api/workspace", {
    method: "GET",
    token: resolveToken(token),
  });
}

export function setWorkspace(path: string, token?: string): Promise<WorkspaceInfo> {
  return request<WorkspaceInfo>("/api/workspace", {
    method: "POST",
    token: resolveToken(token),
    body: { path },
  });
}

export async function pickWorkspaceFolder(token?: string): Promise<WorkspacePickResponse> {
  const controller = new AbortController();
  const timeoutMs = 62000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await request<WorkspacePickResponse>("/api/workspace/pick", {
      method: "POST",
      token: resolveToken(token),
      signal: controller.signal,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") {
      throw new Error("Folder picker timed out");
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export function browseFolders(path?: string, token?: string): Promise<BrowseFoldersResponse> {
  const params = new URLSearchParams();
  if (path) params.set("path", path);
  const qs = params.toString();
  return request<BrowseFoldersResponse>(`/api/workspace/browse${qs ? `?${qs}` : ""}`, {
    method: "GET",
    token: resolveToken(token),
  });
}

export async function clearWorkspace(token?: string): Promise<void> {
  const resolved = resolveToken(token);
  const headers: Record<string, string> = {};
  if (resolved) {
    headers.Authorization = `Bearer ${resolved}`;
  }
  const response = await fetch(`${baseUrl}/api/workspace`, {
    method: "DELETE",
    headers,
  });
  if (!response.ok) {
    let detail = `HTTP ${response.status}`;
    try {
      const text = await response.text();
      if (text) {
        try {
          const parsed = JSON.parse(text) as {
            detail?: string;
            error?: string;
            message?: string;
          };
          detail = parsed.detail || parsed.error || parsed.message || detail;
        } catch {
          detail = text.slice(0, 240);
        }
      }
    } catch {
      // keep HTTP status fallback
    }
    handleUnauthorizedIfNeeded(response.status, Boolean(resolved));
    const err = new Error(detail) as Error & { status?: number };
    err.status = response.status;
    throw err;
  }
}

export function getWorkspaceTree(
  dir?: string,
  depth?: number,
  token?: string,
): Promise<WorkspaceTreeResponse> {
  const params = new URLSearchParams();
  if (dir !== undefined && dir !== "") {
    params.set("dir", dir);
  }
  if (depth !== undefined) {
    params.set("depth", String(depth));
  }
  const qs = params.toString();
  return request<WorkspaceTreeResponse>(`/api/workspace/tree${qs ? `?${qs}` : ""}`, {
    method: "GET",
    token: resolveToken(token),
  });
}

export function readWorkspaceFile(
  path: string,
  token?: string,
): Promise<WorkspaceFileResponse> {
  return request<WorkspaceFileResponse>(
    `/api/workspace/file?path=${encodeURIComponent(path)}`,
    {
      method: "GET",
      token: resolveToken(token),
    },
  );
}

export function writeWorkspaceFile(
  path: string,
  content: string,
  token?: string,
): Promise<WorkspaceWriteResponse> {
  return request<WorkspaceWriteResponse>("/api/workspace/file", {
    method: "POST",
    token: resolveToken(token),
    body: { path, content },
  });
}

export function searchWorkspace(
  query: string,
  path?: string,
  token?: string,
): Promise<WorkspaceSearchResponse> {
  const body: { query: string; path?: string } = { query };
  if (path !== undefined && path !== "") {
    body.path = path;
  }
  return request<WorkspaceSearchResponse>("/api/workspace/search", {
    method: "POST",
    token: resolveToken(token),
    body,
  });
}

export function undoWorkspace(
  path?: string,
  token?: string,
): Promise<WorkspaceUndoResponse> {
  const body: { path?: string } = {};
  if (path !== undefined && path !== "") {
    body.path = path;
  }
  return request<WorkspaceUndoResponse>("/api/workspace/undo", {
    method: "POST",
    token: resolveToken(token),
    body,
  });
}

export interface KbDocumentWithMeta extends KbDocument {
  embedding_dim?: number;
  embedding_model?: string;
}

export interface RagHealthReport {
  total_docs: number;
  embedded_docs: number;
  degraded_bm25_docs: number;
  embedding_models: string[];
  embedding_dims: number[];
  model_drift_detected: boolean;
}

export interface KbCitationsEventPayload {
  citations?: KbCitation[];
  search_mode?: string;
  low_confidence?: boolean;
  abstention_reason?: string | null;
  skipped_dim_mismatch?: number;
  skipped_model_mismatch?: number;
}

export function listKbDocuments(
  token: string,
  params?: {
    department?: string;
    classification?: string;
    search?: string;
    limit?: number;
    offset?: number;
  },
): Promise<{ documents: KbDocumentWithMeta[]; count: number; total: number }> {
  const qs = new URLSearchParams();
  if (params?.department) qs.set("department", params.department);
  if (params?.classification) qs.set("classification", params.classification);
  if (params?.search) qs.set("search", params.search);
  if (params?.limit !== undefined) qs.set("limit", String(params.limit));
  if (params?.offset !== undefined) qs.set("offset", String(params.offset));
  const query = qs.toString();
  return request<{ documents: KbDocumentWithMeta[]; count: number; total: number }>(
    `/api/kb/documents${query ? `?${query}` : ""}`,
    {
      method: "GET",
      token,
    },
  );
}

export function deleteKbDocument(
  token: string,
  documentId: string,
  approved = true,
): Promise<{ document_id: string; deleted: boolean }> {
  const qs = approved ? "?approved=true" : "";
  return request<{ document_id: string; deleted: boolean }>(
    `/api/kb/documents/${encodeURIComponent(documentId)}${qs}`,
    {
      method: "DELETE",
      token,
      body: approved ? { approved: true } : undefined,
    },
  );
}

export function clearKnowledgeBase(
  token: string,
  includeJobs = true,
  approved = true,
): Promise<{
  cleared: boolean;
  deleted_documents: number;
  deleted_chunks: number;
  deleted_jobs: number;
}> {
  const params = new URLSearchParams();
  if (!includeJobs) params.set("include_jobs", "false");
  if (approved) params.set("approved", "true");
  const qs = params.toString();
  return request(`/api/kb${qs ? `?${qs}` : ""}`, {
    method: "DELETE",
    token,
    body: approved ? { approved: true } : undefined,
  });
}

export function getKbChunk(
  token: string,
  documentId: string,
  chunkId: string,
): Promise<KbCitation> {
  return request<KbCitation>(
    `/api/kb/documents/${encodeURIComponent(documentId)}/chunk/${encodeURIComponent(chunkId)}`,
    {
      method: "GET",
      token,
    },
  );
}

export async function pickKbFolder(token: string): Promise<KbPickFolderResponse> {
  const controller = new AbortController();
  const timeoutMs = 62000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await request<KbPickFolderResponse>("/api/kb/pick-folder", {
      method: "POST",
      token,
      signal: controller.signal,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") {
      throw new Error("Folder picker timed out");
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export function ingestKbFolder(
  token: string,
  payload: {
    folder_path: string;
    department?: string;
    classification?: string;
    doc_type?: string;
    allowed_roles?: string[];
    recursive?: boolean;
    embed?: boolean;
    ocr_fallback?: boolean;
    max_files?: number;
    approved?: boolean;
    confirm_approval?: boolean;
  },
): Promise<KbIngestJob> {
  return request<KbIngestJob>("/api/kb/ingest-folder", {
    method: "POST",
    token,
    body: payload,
    timeoutMs: 300_000,
  });
}

export function listKbJobs(
  token: string,
  limit?: number,
): Promise<{ jobs: KbIngestJob[]; count: number }> {
  const qs = new URLSearchParams();
  if (limit !== undefined) qs.set("limit", String(limit));
  const query = qs.toString();
  return request<{ jobs: KbIngestJob[]; count: number }>(
    `/api/kb/jobs${query ? `?${query}` : ""}`,
    {
      method: "GET",
      token,
    },
  );
}

export function getKbStats(token: string): Promise<KbStats> {
  return request<KbStats>("/api/kb/stats", {
    method: "GET",
    token,
  });
}

export function getKbHealth(token: string): Promise<RagHealthReport> {
  return request<RagHealthReport>("/api/kb/health", {
    method: "GET",
    token,
  });
}

export function backfillKbEmbeddings(
  token: string,
  opts?: { approved?: boolean; confirm_approval?: boolean },
): Promise<WorkerResponse> {
  return runWorker(
    token,
    {
      worker: "rag",
      action: "backfill_embeddings",
      args: {},
      approved: opts?.approved ?? true,
      confirm_approval: opts?.confirm_approval,
    },
    { timeoutMs: 300_000 },
  );
}

export function createOcrJob(
  token: string,
  payload: {
    pdf_b64?: string;
    image_b64?: string;
    filename?: string;
    task?: string;
    dpi?: number;
    max_pages?: number;
    ocr_doc_id?: string;
    department?: string;
    classification?: string;
    allowed_roles?: string[];
  },
): Promise<{ job_id: string; ocr_doc_id: string; status: string }> {
  return request<{ job_id: string; ocr_doc_id: string; status: string }>(
    "/api/ocr/jobs",
    {
      method: "POST",
      token,
      body: payload,
      timeoutMs: 120_000,
    },
  );
}

export function getOcrJob(
  token: string,
  jobId: string,
): Promise<OcrJobRecord> {
  return request<OcrJobRecord>(
    `/api/ocr/jobs/${encodeURIComponent(jobId)}`,
    {
      method: "GET",
      token,
    },
  );
}

export function getOcrDoc(
  token: string,
  ocrDocId: string,
): Promise<OcrDocumentRecord> {
  return request<OcrDocumentRecord>(
    `/api/ocr/docs/${encodeURIComponent(ocrDocId)}`,
    {
      method: "GET",
      token,
    },
  );
}

export function getOcrReviewQueue(
  token: string,
  params?: { department?: string; status?: string; limit?: number },
): Promise<{
  items?: OcrReviewItem[];
  queue?: OcrReviewItem[];
  pages?: OcrReviewItem[];
  count?: number;
}> {
  const qs = new URLSearchParams();
  if (params?.department) qs.set("department", params.department);
  if (params?.status) qs.set("status", params.status);
  if (params?.limit !== undefined) qs.set("limit", String(params.limit));
  const query = qs.toString();
  return request(
    `/api/ocr/review-queue${query ? `?${query}` : ""}`,
    {
      method: "GET",
      token,
    },
  );
}

export function correctOcrPage(
  token: string,
  ocrDocId: string,
  pageNo: number,
  text: string,
  approved = true,
): Promise<Record<string, unknown>> {
  return request<Record<string, unknown>>(
    `/api/ocr/docs/${encodeURIComponent(ocrDocId)}/pages/${encodeURIComponent(String(pageNo))}/correct`,
    {
      method: "POST",
      token,
      body: {
        text,
        text_markdown: text,
        approved,
      },
    },
  );
}

export function indexOcrDoc(
  token: string,
  ocrDocId: string,
  opts?: {
    department?: string;
    classification?: string;
    embed?: boolean;
    approved?: boolean;
  },
): Promise<Record<string, unknown>> {
  return request<Record<string, unknown>>(
    `/api/ocr/docs/${encodeURIComponent(ocrDocId)}/index`,
    {
      method: "POST",
      token,
      body: {
        department: opts?.department,
        classification: opts?.classification,
        embed: opts?.embed ?? true,
        approved: opts?.approved ?? true,
      },
    },
  );
}
