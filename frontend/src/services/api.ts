import type {
  AuditResponse,
  HealthResponse,
  LoginResponse,
  ModelsStatus,
  NetworkStatus,
  TaskEvent,
  TaskMode,
  TaskResponse,
  UserRole,
  WorkerPayload,
  WorkerResponse,
} from "../types/api";

const STORAGE_KEY_API = "localcodex.apiBaseUrl";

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
  method?: "GET" | "POST";
  token?: string | null;
  body?: unknown;
  rawText?: boolean;
}

async function request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  const { method = "GET", token = null, body = null, rawText = false } = opts;
  const headers: Record<string, string> = {};
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  if (body !== null && body !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body !== null && body !== undefined ? JSON.stringify(body) : undefined,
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
    const err = new Error(detail) as Error & { status?: number };
    err.status = response.status;
    throw err;
  }

  if (rawText) {
    return (await response.text()) as T;
  }
  return (await response.json()) as T;
}

export function getHealth(): Promise<HealthResponse> {
  return request<HealthResponse>("/api/health");
}

export function login(username: string, role: UserRole): Promise<LoginResponse> {
  return request<LoginResponse>("/api/auth/login", {
    method: "POST",
    body: { username, role },
  });
}

export function getModels(): Promise<ModelsStatus> {
  return request<ModelsStatus>("/api/models");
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

export function getAuditEvents(token: string): Promise<AuditResponse> {
  return request<AuditResponse>("/api/audit/events", { method: "GET", token });
}

export function runWorker(
  token: string,
  payload: WorkerPayload,
): Promise<WorkerResponse> {
  return request<WorkerResponse>("/api/workers/run", {
    method: "POST",
    token,
    body: {
      worker: payload.worker,
      action: payload.action,
      args: payload.args,
    },
  });
}
