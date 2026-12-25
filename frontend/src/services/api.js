const DEFAULT_BASE_URL =
  typeof window !== "undefined" && window.LOCALCODEX_API_URL
    ? window.LOCALCODEX_API_URL
    : "http://127.0.0.1:8080";

let baseUrl = normalizeBaseUrl(DEFAULT_BASE_URL);

function normalizeBaseUrl(url) {
  return String(url || "").replace(/\/+$/, "");
}

export function setApiBaseUrl(url) {
  baseUrl = normalizeBaseUrl(url);
}

export function getApiBaseUrl() {
  return baseUrl;
}

async function request(path, { method = "GET", token = null, body = null, rawText = false } = {}) {
  const headers = {};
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
          const parsed = JSON.parse(text);
          detail = parsed.detail || parsed.error || parsed.message || detail;
        } catch {
          detail = text.slice(0, 240);
        }
      }
    } catch {
      // keep default status error
    }
    const err = new Error(detail);
    err.status = response.status;
    throw err;
  }

  if (rawText) {
    return response.text();
  }
  return response.json();
}

export function getHealth() {
  return request("/api/health");
}

export function login(username, role) {
  return request("/api/auth/login", {
    method: "POST",
    body: { username, role },
  });
}

export function getModels() {
  return request("/api/models");
}

export function getNetworkStatus() {
  return request("/api/network/status");
}

export function createTask(token, { prompt, has_image_or_pdf = false, mode = "auto" }) {
  return request("/api/tasks", {
    method: "POST",
    token,
    body: { prompt, has_image_or_pdf, mode },
  });
}

export function approveTask(token, taskId, approved) {
  return request(`/api/tasks/${encodeURIComponent(taskId)}/approve`, {
    method: "POST",
    token,
    body: { approved: Boolean(approved) },
  });
}

export async function getTaskEvents(token, taskId) {
  const text = await request(`/api/tasks/${encodeURIComponent(taskId)}/events`, {
    method: "GET",
    token,
    rawText: true,
  });

  const events = [];
  for (const line of String(text).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) {
      continue;
    }
    const payload = trimmed.slice(5).trim();
    if (!payload) {
      continue;
    }
    try {
      events.push(JSON.parse(payload));
    } catch {
      events.push({ raw: payload });
    }
  }
  return events;
}

export function getAuditEvents(token) {
  return request("/api/audit/events", {
    method: "GET",
    token,
  });
}

export function runWorker(token, payload) {
  return request("/api/workers/run", {
    method: "POST",
    token,
    body: payload,
  });
}
