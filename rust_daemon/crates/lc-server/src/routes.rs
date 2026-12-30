//! Minimal HTTP/1.1 parser, response builder, SSE formatter, and route dispatcher.

use std::io::{BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use lc_agent::{TaskState, TaskStateMachine};
use lc_core::{escape_json, LcError, TraceContext};
use lc_policy::{Decision, PermissionMode, Role, ToolRequest};
use lc_router::{classify_role, ModelRole, SwapPolicy, TaskHints};

use lc_sovereignty::sha256_hex;

use crate::auth::{
    base64_decode_standard, base64_encode_standard, extract_json_bool, extract_json_string,
    extract_json_string_array, extract_json_u64, issue_jwt, role_from_str, role_to_str,
    verify_jwt, JwtClaims,
};
use crate::{
    compute_utilization_pct, derive_title, effective_num_ctx, estimate_messages_tokens,
    format_memory_system_prefix, ollama_keep_alive, sanitize_id, AppState,
};

/// Parsed HTTP/1.1 request.
#[derive(Debug, Clone)]
pub struct HttpRequest {
    pub method: String,
    pub path: String,
    pub query: String,
    pub headers: Vec<(String, String)>,
    pub body: String,
}

impl HttpRequest {
    /// Looks up a header value case-insensitively.
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }

    /// Extracts the Bearer token from the `Authorization` header, if present.
    pub fn bearer_token(&self) -> Option<&str> {
        let raw = self.header("authorization")?.trim();
        let mut parts = raw.split_whitespace();
        let scheme = parts.next()?;
        let token = parts.next()?;
        if scheme.eq_ignore_ascii_case("bearer") && !token.is_empty() {
            Some(token)
        } else {
            None
        }
    }
}

/// HTTP/1.1 response ready for serialization over TCP.
#[derive(Debug, Clone)]
pub struct HttpResponse {
    pub status: u16,
    pub reason: &'static str,
    pub content_type: &'static str,
    pub body: String,
    pub raw_bytes: Option<Vec<u8>>,
    pub extra_headers: Vec<(String, String)>,
    pub cors_origin: Option<String>,
}

impl HttpResponse {
    /// Builds a JSON response.
    pub fn json(status: u16, body: impl Into<String>) -> Self {
        Self {
            status,
            reason: status_reason(status),
            content_type: "application/json",
            body: body.into(),
            raw_bytes: None,
            extra_headers: Vec::new(),
            cors_origin: None,
        }
    }

    /// Builds a raw binary download response.
    pub fn binary(
        status: u16,
        content_type: &'static str,
        bytes: Vec<u8>,
        filename: &str,
        sha256: &str,
    ) -> Self {
        Self {
            status,
            reason: status_reason(status),
            content_type,
            body: String::new(),
            raw_bytes: Some(bytes),
            extra_headers: vec![
                (
                    "Content-Disposition".into(),
                    format!("attachment; filename=\"{}\"", filename.replace('"', "")),
                ),
                ("X-Content-SHA256".into(), sha256.to_string()),
            ],
            cors_origin: None,
        }
    }

    /// Builds an empty `204 No Content` response (used for CORS preflight).
    pub fn no_content() -> Self {
        Self {
            status: 204,
            reason: status_reason(204),
            content_type: "text/plain",
            body: String::new(),
            raw_bytes: None,
            extra_headers: Vec::new(),
            cors_origin: None,
        }
    }

    /// Builds a Server-Sent Events (`text/event-stream`) response.
    pub fn sse(body: impl Into<String>) -> Self {
        Self {
            status: 200,
            reason: "OK",
            content_type: "text/event-stream",
            body: body.into(),
            raw_bytes: None,
            extra_headers: Vec::new(),
            cors_origin: None,
        }
    }

    /// Builds a JSON error response with a consistent `{"error":"..."}` envelope.
    pub fn error_json(status: u16, message: &str) -> Self {
        Self::json(status, format!("{{\"error\":\"{}\"}}", escape_json(message)))
    }

    /// Attaches a validated loopback CORS origin header.
    pub fn with_cors_origin(mut self, origin: Option<String>) -> Self {
        self.cors_origin = origin;
        self
    }

    /// Serializes this response into HTTP/1.1 wire bytes.
    pub fn to_http_bytes(&self) -> Vec<u8> {
        let cors_headers = match &self.cors_origin {
            Some(origin) => format!(
                "Access-Control-Allow-Origin: {origin}\r\nAccess-Control-Allow-Methods: GET, POST, DELETE, OPTIONS\r\nAccess-Control-Allow-Headers: Content-Type, Authorization\r\nAccess-Control-Expose-Headers: X-Content-SHA256, Content-Disposition\r\nAccess-Control-Max-Age: 600\r\nVary: Origin\r\n"
            ),
            None => String::new(),
        };
        let mut extra = String::new();
        for (k, v) in &self.extra_headers {
            extra.push_str(&format!("{k}: {v}\r\n"));
        }
        let payload = self
            .raw_bytes
            .as_deref()
            .unwrap_or_else(|| self.body.as_bytes());
        let header = format!(
            "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: close\r\nCache-Control: no-store\r\n{}{}\r\n",
            self.status,
            self.reason,
            self.content_type,
            payload.len(),
            cors_headers,
            extra
        );
        let mut bytes = Vec::with_capacity(header.len() + payload.len());
        bytes.extend_from_slice(header.as_bytes());
        bytes.extend_from_slice(payload);
        bytes
    }
}

pub(crate) fn allowed_loopback_origin(req: &HttpRequest) -> Option<String> {
    let origin = req.header("origin")?.trim();
    let without_scheme = origin
        .strip_prefix("http://")
        .or_else(|| origin.strip_prefix("https://"))?;
    let host = without_scheme.split(':').next()?;
    if matches!(host, "127.0.0.1" | "localhost" | "[::1]") {
        Some(origin.to_string())
    } else {
        None
    }
}

/// Maximum allowed HTTP request body size (70 MiB, accommodates 50 MB raw base64 JSON).
pub const MAX_HTTP_BODY_BYTES: usize = 70 * 1024 * 1024;

/// Default maximum runtime in seconds for a Python worker subprocess.
pub const DEFAULT_WORKER_MAX_RUNTIME_S: u64 = 300;

/// Maximum captured stdout bytes from a Python worker subprocess (32 MiB).
pub const MAX_WORKER_STDOUT_BYTES: usize = 32 * 1024 * 1024;

/// Maximum retained stderr bytes drained from a Python worker subprocess (64 KiB).
const MAX_WORKER_STDERR_BYTES: usize = 64 * 1024;

/// Maps an HTTP request parse error to the appropriate status code (`413` for oversized bodies).
pub fn http_error_status(err: &LcError) -> u16 {
    let msg = err.to_string();
    if msg.contains("Payload Too Large") || msg.contains("exceeds 70 MiB") {
        413
    } else {
        400
    }
}

fn status_reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        201 => "Created",
        202 => "Accepted",
        204 => "No Content",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        409 => "Conflict",
        413 => "Payload Too Large",
        500 => "Internal Server Error",
        502 => "Bad Gateway",
        504 => "Gateway Timeout",
        _ => "OK",
    }
}

/// Reads and parses a single HTTP/1.1 request from `stream`.
///
/// Returns `Ok(None)` when the peer closes cleanly before sending any bytes.
pub fn parse_http_request(stream: &mut impl Read) -> Result<Option<HttpRequest>, LcError> {
    let mut raw = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    let header_end: usize;

    loop {
        if let Some(pos) = find_header_end(&raw) {
            header_end = pos;
            break;
        }
        let n = stream
            .read(&mut chunk)
            .map_err(|e| LcError::Io(format!("failed reading request: {e}")))?;
        if n == 0 {
            if raw.is_empty() {
                return Ok(None);
            }
            return Err(LcError::InvalidInput("truncated HTTP request headers".into()));
        }
        raw.extend_from_slice(&chunk[..n]);
        if raw.len() > 64 * 1024 {
            return Err(LcError::InvalidInput("HTTP headers exceed 64 KiB limit".into()));
        }
    }

    let header_str = std::str::from_utf8(&raw[..header_end])
        .map_err(|_| LcError::InvalidInput("invalid UTF-8 in HTTP headers".into()))?;
    let mut lines = header_str.split("\r\n");
    let request_line = lines
        .next()
        .ok_or_else(|| LcError::InvalidInput("missing HTTP request line".into()))?;
    let mut req_parts = request_line.split_whitespace();
    let method = req_parts
        .next()
        .ok_or_else(|| LcError::InvalidInput("missing HTTP method".into()))?
        .to_string();
    let full_target = req_parts
        .next()
        .ok_or_else(|| LcError::InvalidInput("missing HTTP target".into()))?;
    let (path, query) = full_target
        .split_once('?')
        .map(|(p, q)| (p.to_string(), q.to_string()))
        .unwrap_or_else(|| (full_target.to_string(), String::new()));

    let mut headers = Vec::new();
    let mut content_length: usize = 0;
    for line in lines {
        if line.is_empty() {
            continue;
        }
        if let Some((name, value)) = line.split_once(':') {
            let trimmed_name = name.trim().to_string();
            let trimmed_value = value.trim().to_string();
            if trimmed_name.eq_ignore_ascii_case("content-length") {
                content_length = trimmed_value
                    .parse::<usize>()
                    .map_err(|_| LcError::InvalidInput("invalid Content-Length header".into()))?;
                if content_length > MAX_HTTP_BODY_BYTES {
                    return Err(LcError::InvalidInput(
                        "Payload Too Large: HTTP body exceeds 70 MiB limit".into(),
                    ));
                }
            }
            headers.push((trimmed_name, trimmed_value));
        }
    }

    let body_start = header_end + 4;
    let mut body_bytes = raw[body_start..].to_vec();
    while body_bytes.len() < content_length {
        let remaining = content_length - body_bytes.len();
        let to_read = remaining.min(chunk.len());
        let n = stream
            .read(&mut chunk[..to_read])
            .map_err(|e| LcError::Io(format!("failed reading request body: {e}")))?;
        if n == 0 {
            return Err(LcError::InvalidInput("truncated HTTP request body".into()));
        }
        body_bytes.extend_from_slice(&chunk[..n]);
    }
    body_bytes.truncate(content_length);

    let body = String::from_utf8(body_bytes)
        .map_err(|_| LcError::InvalidInput("invalid UTF-8 in HTTP request body".into()))?;

    Ok(Some(HttpRequest {
        method,
        path,
        query,
        headers,
        body,
    }))
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

/// In-memory task record tracked by [`AppState`].
#[derive(Debug, Clone)]
pub struct TaskRecord {
    pub id: String,
    pub trace_id: String,
    pub prompt: String,
    pub role: ModelRole,
    pub model_id: String,
    pub state_machine: TaskStateMachine,
    pub events: Vec<String>,
    pub pending_approval: bool,
}

/// In-memory background OCR job record tracked independently of `AppState` lock.
#[derive(Debug, Clone)]
pub struct OcrJobRecord {
    pub job_id: String,
    pub ocr_doc_id: String,
    pub status: String,
    pub filename: String,
    pub total_pages: u64,
    pub processed_pages: u64,
    pub quarantined_pages: u64,
    pub failed_pages: u64,
    pub truncated: bool,
    pub error: Option<String>,
    pub created_at_ms: u64,
    pub updated_at_ms: u64,
    pub result_json: Option<String>,
}

impl OcrJobRecord {
    /// Serializes this job record as a compact JSON object.
    pub fn to_json(&self) -> String {
        let error_json = match &self.error {
            Some(e) => format!("\"{}\"", escape_json(e)),
            None => "null".to_string(),
        };
        let result_field = match &self.result_json {
            Some(r) => format!(",\"result\":{}", compact_json_single_line(r)),
            None => String::new(),
        };
        format!(
            "{{\"job_id\":\"{}\",\"ocr_doc_id\":\"{}\",\"status\":\"{}\",\"filename\":\"{}\",\"total_pages\":{},\"processed_pages\":{},\"quarantined_pages\":{},\"failed_pages\":{},\"truncated\":{},\"error\":{error_json},\"created_at_ms\":{},\"updated_at_ms\":{}{result_field}}}",
            escape_json(&self.job_id),
            escape_json(&self.ocr_doc_id),
            escape_json(&self.status),
            escape_json(&self.filename),
            self.total_pages,
            self.processed_pages,
            self.quarantined_pages,
            self.failed_pages,
            self.truncated,
            self.created_at_ms,
            self.updated_at_ms
        )
    }
}

/// Dispatches an incoming [`HttpRequest`] against the shared daemon [`AppState`].
pub fn route_request(state: &Arc<Mutex<AppState>>, req: &HttpRequest) -> HttpResponse {
    let cors_origin = allowed_loopback_origin(req);
    if req.method == "OPTIONS" {
        return HttpResponse::no_content().with_cors_origin(cors_origin);
    }

    let now_s = current_unix_s();
    let now_ms = current_unix_ms();

    // Handle native folder pickers, Python worker calls, KB routes, and OCR routes
    // outside `state.lock()` so health/status/audit/cancel endpoints stay responsive.
    if req.method == "POST" && req.path == "/api/workspace/pick" {
        return crate::workspace::handle_pick_workspace_unlocked(state, req, now_s, now_ms)
            .with_cors_origin(cors_origin);
    }
    if req.method == "POST" && req.path == "/api/kb/pick-folder" {
        return handle_kb_pick_folder_unlocked(state, req, now_s).with_cors_origin(cors_origin);
    }
    if req.method == "POST" && req.path == "/api/workers/run" {
        return handle_run_worker_unlocked(state, req, now_s, now_ms).with_cors_origin(cors_origin);
    }
    if req.method == "GET" && req.path == "/api/kb/documents" {
        return handle_kb_list_documents_unlocked(state, req, now_s).with_cors_origin(cors_origin);
    }
    if req.method == "GET"
        && req.path.starts_with("/api/kb/documents/")
        && req.path.contains("/chunk/")
    {
        let rest = &req.path["/api/kb/documents/".len()..];
        let resp = match rest.split_once("/chunk/") {
            Some((raw_id, raw_chunk_id)) => {
                handle_kb_get_chunk_unlocked(state, req, raw_id, raw_chunk_id, now_s)
            }
            None => HttpResponse::error_json(400, "invalid chunk route"),
        };
        return resp.with_cors_origin(cors_origin);
    }
    if req.method == "DELETE" && req.path.starts_with("/api/kb/documents/") {
        let raw_id = &req.path["/api/kb/documents/".len()..];
        return handle_kb_delete_document_unlocked(state, req, raw_id, now_s, now_ms)
            .with_cors_origin(cors_origin);
    }
    if req.method == "POST" && req.path == "/api/kb/ingest-folder" {
        return handle_kb_ingest_folder_unlocked(state, req, now_s, now_ms)
            .with_cors_origin(cors_origin);
    }
    if req.method == "GET" && req.path == "/api/kb/jobs" {
        return handle_kb_list_jobs_unlocked(state, req, now_s).with_cors_origin(cors_origin);
    }
    if req.method == "GET" && req.path == "/api/kb/stats" {
        return handle_kb_stats_unlocked(state, req, now_s).with_cors_origin(cors_origin);
    }
    if req.method == "GET" && req.path == "/api/kb/health" {
        return handle_kb_health_unlocked(state, req, now_s).with_cors_origin(cors_origin);
    }
    if req.method == "DELETE" && req.path == "/api/kb" {
        return handle_kb_clear_unlocked(state, req, now_s, now_ms).with_cors_origin(cors_origin);
    }
    // Production OCR pipeline routes (all unlocked).
    if req.method == "POST" && req.path == "/api/ocr/jobs" {
        return handle_ocr_create_job_unlocked(state, req, now_s, now_ms)
            .with_cors_origin(cors_origin);
    }
    if req.method == "GET" && req.path.starts_with("/api/ocr/jobs/") {
        let job_id = &req.path["/api/ocr/jobs/".len()..];
        return handle_ocr_get_job_unlocked(state, req, job_id, now_s)
            .with_cors_origin(cors_origin);
    }
    if req.method == "GET" && req.path == "/api/ocr/review-queue" {
        return handle_ocr_review_queue_unlocked(state, req, now_s).with_cors_origin(cors_origin);
    }
    if req.method == "POST"
        && req.path.starts_with("/api/ocr/docs/")
        && req.path.contains("/pages/")
        && req.path.ends_with("/correct")
    {
        let rest = &req.path["/api/ocr/docs/".len()..req.path.len() - "/correct".len()];
        let resp = match rest.split_once("/pages/") {
            Some((raw_id, raw_page_no)) => {
                handle_ocr_correct_page_unlocked(state, req, raw_id, raw_page_no, now_s, now_ms)
            }
            None => HttpResponse::error_json(400, "invalid OCR page correction route"),
        };
        return resp.with_cors_origin(cors_origin);
    }
    if req.method == "POST"
        && req.path.starts_with("/api/ocr/docs/")
        && req.path.ends_with("/index")
    {
        let raw_id = &req.path["/api/ocr/docs/".len()..req.path.len() - "/index".len()];
        return handle_ocr_index_doc_unlocked(state, req, raw_id, now_s, now_ms)
            .with_cors_origin(cors_origin);
    }
    if req.method == "GET" && req.path.starts_with("/api/ocr/docs/") {
        let raw_id = &req.path["/api/ocr/docs/".len()..];
        return handle_ocr_get_doc_unlocked(state, req, raw_id, now_s)
            .with_cors_origin(cors_origin);
    }

    let mut guard = match state.lock() {
        Ok(g) => g,
        Err(_) => {
            return HttpResponse::error_json(500, "internal state lock error")
                .with_cors_origin(cors_origin);
        }
    };

    let response = match (req.method.as_str(), req.path.as_str()) {
        ("GET", "/api/health") => {
            let audit_err_json = match guard.audit_write_error.as_deref() {
                Some(e) => format!("\"{}\"", escape_json(e)),
                None => "null".to_string(),
            };
            let body = format!(
                "{{\"status\":\"ok\",\"version\":\"{}\",\"profile_id\":\"{}\",\"external_calls\":{},\"dev_auth\":{},\"audit_persisted\":{},\"audit_count\":{},\"audit_write_error\":{audit_err_json}}}",
                include_str!("../../../../VERSION").trim(),
                escape_json(&guard.router.profile().profile_id),
                guard.egress.external_calls(),
                guard.dev_auth,
                guard.audit_path.is_some(),
                guard.audit.records().len()
            );
            HttpResponse::json(200, body)
        }
        ("POST", "/api/auth/login") => handle_login(&mut guard, req, now_s, now_ms),
        ("POST", "/api/auth/logout") => handle_logout(&mut guard, req, now_s, now_ms),
        ("GET", "/api/auth/me") => handle_auth_me(&guard, req, now_s),
        ("POST", "/api/auth/users") => handle_upsert_user(&mut guard, req, now_s, now_ms),
        ("GET", "/api/models") => HttpResponse::json(200, guard.router.status_json()),
        ("GET", "/api/models/installed") => {
            drop(guard);
            handle_models_installed_unlocked()
        }
        ("GET", "/api/conversations") => handle_list_conversations(&guard, req, now_s),
        ("GET", "/api/memory/facts") => handle_list_memory_facts(&guard, req, now_s),
        ("POST", "/api/memory/facts") => handle_add_memory_fact(&mut guard, req, now_s, now_ms),
        ("GET", "/api/memory/stats") => handle_memory_stats(&guard, req, now_s),
        ("POST", path) if path.starts_with("/api/conversations/") && path.ends_with("/rename") => {
            let conv_id = &path["/api/conversations/".len()..path.len() - "/rename".len()];
            handle_rename_conversation(&mut guard, req, conv_id, now_s, now_ms)
        }
        ("POST", path) if path.starts_with("/api/conversations/") && path.ends_with("/compact") => {
            let conv_id = &path["/api/conversations/".len()..path.len() - "/compact".len()];
            handle_compact_conversation(&mut guard, req, conv_id, now_s, now_ms)
        }
        ("POST", path) if path.starts_with("/api/conversations/") && path.ends_with("/delete") => {
            let conv_id = &path["/api/conversations/".len()..path.len() - "/delete".len()];
            handle_delete_conversation(&mut guard, req, conv_id, now_s)
        }
        ("DELETE", path) if path.starts_with("/api/conversations/") => {
            let conv_id = &path["/api/conversations/".len()..];
            handle_delete_conversation(&mut guard, req, conv_id, now_s)
        }
        ("GET", path) if path.starts_with("/api/conversations/") => {
            let conv_id = &path["/api/conversations/".len()..];
            handle_get_conversation(&guard, req, conv_id, now_s)
        }
        ("POST", path) if path.starts_with("/api/memory/facts/") && path.ends_with("/delete") => {
            let fact_id = &path["/api/memory/facts/".len()..path.len() - "/delete".len()];
            handle_delete_memory_fact(&mut guard, req, fact_id, now_s)
        }
        ("DELETE", path) if path.starts_with("/api/memory/facts/") => {
            let fact_id = &path["/api/memory/facts/".len()..];
            handle_delete_memory_fact(&mut guard, req, fact_id, now_s)
        }
        ("GET", "/api/artifacts") => handle_list_artifacts(&guard, req, now_s),
        ("GET", "/api/artifacts/download") => handle_download_artifact(&guard, req, now_s),
        ("GET", "/api/workspace") => crate::workspace::handle_get_workspace(&guard, req, now_s),
        ("POST", "/api/workspace") => crate::workspace::handle_set_workspace(&mut guard, req, now_s, now_ms),
        ("DELETE", "/api/workspace") => crate::workspace::handle_clear_workspace(&mut guard, req, now_s),
        ("GET", "/api/workspace/browse") => crate::workspace::handle_browse_folders(&guard, req, now_s),
        ("GET", "/api/workspace/tree") => crate::workspace::handle_workspace_tree(&guard, req, now_s),
        ("GET", "/api/workspace/file") => crate::workspace::handle_workspace_read_file(&guard, req, now_s),
        ("POST", "/api/workspace/file") => crate::workspace::handle_workspace_write_file(&mut guard, req, now_s, now_ms),
        ("POST", "/api/workspace/search") => crate::workspace::handle_workspace_search(&guard, req, now_s),
        ("POST", "/api/workspace/undo") => crate::workspace::handle_workspace_undo(&mut guard, req, now_s, now_ms),
        ("POST", "/api/tasks") => handle_create_task(&mut guard, req, now_s, now_ms),
        ("GET", "/api/audit/events") => handle_get_audit_events(&guard, req, now_s),
        ("GET", "/api/compliance/report") => handle_compliance_report(&guard, req, now_s),
        ("GET", "/api/network/status") => {
            let ext = guard.egress.external_calls();
            let allowed = guard.egress.allowed_local_calls();
            let blocked = guard.egress.blocked_attempts();
            let zero_egress = ext == 0;
            let body = format!(
                "{{\"external_calls\":{ext},\"allowed_local_calls\":{allowed},\"blocked_attempts\":{blocked},\"zero_egress\":{zero_egress}}}"
            );
            HttpResponse::json(200, body)
        }
        ("POST", path) if path.starts_with("/api/tasks/") && path.ends_with("/approve") => {
            let task_id = &path["/api/tasks/".len()..path.len() - "/approve".len()];
            handle_approve_task(&mut guard, req, task_id, now_s, now_ms)
        }
        ("POST", path) if path.starts_with("/api/tasks/") && path.ends_with("/cancel") => {
            let task_id = &path["/api/tasks/".len()..path.len() - "/cancel".len()];
            handle_cancel_task(&mut guard, req, task_id, now_s)
        }
        ("POST", path) if path.starts_with("/api/tasks/") && path.ends_with("/undo") => {
            let task_id = &path["/api/tasks/".len()..path.len() - "/undo".len()];
            handle_undo_task(&mut guard, req, task_id, now_s)
        }
        ("GET", path) if path.starts_with("/api/tasks/") && path.ends_with("/events") => {
            let task_id = &path["/api/tasks/".len()..path.len() - "/events".len()];
            handle_get_task_events(&guard, req, task_id, now_s)
        }
        _ => HttpResponse::error_json(404, "route not found"),
    };
    response.with_cors_origin(cors_origin)
}

pub(crate) fn require_auth(state: &AppState, req: &HttpRequest, now_s: u64) -> Result<JwtClaims, HttpResponse> {
    if state.jwt_secret.is_empty() {
        return Err(HttpResponse::error_json(500, "JWT secret is not configured"));
    }
    let token = req
        .bearer_token()
        .ok_or_else(|| HttpResponse::error_json(401, "missing bearer token"))?;
    let claims = verify_jwt(token, &state.jwt_secret, now_s)
        .map_err(|_| HttpResponse::error_json(401, "invalid or expired bearer token"))?;
    if !claims.jti.is_empty() && state.revocations.is_revoked(&claims.jti) {
        return Err(HttpResponse::error_json(401, "token has been revoked"));
    }
    Ok(claims)
}

fn handle_login(state: &mut AppState, req: &HttpRequest, now_s: u64, now_ms: u64) -> HttpResponse {
    if state.jwt_secret.is_empty() {
        return HttpResponse::error_json(500, "JWT secret is not configured");
    }

    let username = match extract_json_string(&req.body, "username") {
        Some(u) if !u.trim().is_empty() => u.trim().to_string(),
        _ => return HttpResponse::error_json(400, "missing or empty 'username'"),
    };
    let password = extract_json_string(&req.body, "password").unwrap_or_default();

    let role = if state.dev_auth {
        // Explicit dev/demo mode: allow quick role selection, still checking password if supplied
        // for an existing account.
        if !password.is_empty() && state.user_store.get_role(&username).is_some() {
            match state.user_store.authenticate(&username, &password) {
                Some(r) => r,
                None => {
                    let ctx = TraceContext::new("auth", "login");
                    state.append_audit(
                        &ctx,
                        now_ms,
                        "auth_login_failed",
                        format!("{{\"actor\":\"{}\",\"reason\":\"invalid_password\"}}", escape_json(&username)),
                    );
                    return HttpResponse::error_json(401, "invalid username or password");
                }
            }
        } else {
            let role_str = match extract_json_string(&req.body, "role") {
                Some(r) => r,
                None => return HttpResponse::error_json(400, "missing 'role'"),
            };
            match role_from_str(&role_str) {
                Some(r) => r,
                None => {
                    return HttpResponse::error_json(
                        400,
                        "invalid 'role'; expected admin, engineer, or reviewer",
                    )
                }
            }
        }
    } else {
        // Production / hardened mode: require valid password and use server-stored role ONLY.
        if password.is_empty() {
            return HttpResponse::error_json(401, "password is required");
        }
        match state.user_store.authenticate(&username, &password) {
            Some(r) => r,
            None => {
                let ctx = TraceContext::new("auth", "login");
                state.append_audit(
                    &ctx,
                    now_ms,
                    "auth_login_failed",
                    format!("{{\"actor\":\"{}\",\"reason\":\"invalid_credentials\"}}", escape_json(&username)),
                );
                return HttpResponse::error_json(401, "invalid username or password");
            }
        }
    };

    let claims = JwtClaims::new(username.clone(), role, now_s + 3600);

    let token = match issue_jwt(&claims, &state.jwt_secret) {
        Ok(t) => t,
        Err(e) => return HttpResponse::error_json(500, &e.to_string()),
    };

    let ctx = TraceContext::new("auth", "login");
    state.append_audit(
        &ctx,
        now_ms,
        "auth_login_ok",
        format!(
            "{{\"actor\":\"{}\",\"role\":\"{}\",\"status\":\"OK\"}}",
            escape_json(&username),
            role_to_str(role)
        ),
    );

    let body = format!(
        "{{\"token\":\"{}\",\"role\":\"{}\",\"username\":\"{}\"}}",
        escape_json(&token),
        role_to_str(role),
        escape_json(&username)
    );
    HttpResponse::json(200, body)
}

fn handle_logout(state: &mut AppState, req: &HttpRequest, now_s: u64, now_ms: u64) -> HttpResponse {
    let claims = match require_auth(state, req, now_s) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if !claims.jti.is_empty() {
        if let Err(e) = state.revocations.revoke(&claims.jti) {
            return HttpResponse::error_json(500, &format!("failed revoking token: {e}"));
        }
    }
    let ctx = TraceContext::new("auth", "logout");
    state.append_audit(
        &ctx,
        now_ms,
        "auth_logout",
        format!(
            "{{\"actor\":\"{}\",\"role\":\"{}\",\"status\":\"OK\"}}",
            escape_json(&claims.sub),
            role_to_str(claims.role)
        ),
    );
    HttpResponse::json(200, "{\"ok\":true}")
}

fn handle_auth_me(state: &AppState, req: &HttpRequest, now_s: u64) -> HttpResponse {
    let claims = match require_auth(state, req, now_s) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    let body = format!(
        "{{\"username\":\"{}\",\"role\":\"{}\",\"exp_unix_s\":{}}}",
        escape_json(&claims.sub),
        role_to_str(claims.role),
        claims.exp_unix_s
    );
    HttpResponse::json(200, body)
}

fn handle_upsert_user(
    state: &mut AppState,
    req: &HttpRequest,
    now_s: u64,
    now_ms: u64,
) -> HttpResponse {
    let claims = match require_auth(state, req, now_s) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if claims.role != Role::Admin {
        return HttpResponse::error_json(403, "admin role required");
    }
    let username = match extract_json_string(&req.body, "username") {
        Some(u) if !u.trim().is_empty() => u.trim().to_string(),
        _ => return HttpResponse::error_json(400, "missing or empty 'username'"),
    };
    let password = match extract_json_string(&req.body, "password") {
        Some(p) if !p.is_empty() => p,
        _ => return HttpResponse::error_json(400, "missing or empty 'password'"),
    };
    let role_str = match extract_json_string(&req.body, "role") {
        Some(r) => r,
        None => return HttpResponse::error_json(400, "missing 'role'"),
    };
    let role = match role_from_str(&role_str) {
        Some(r) => r,
        None => {
            return HttpResponse::error_json(
                400,
                "invalid 'role'; expected admin, engineer, or reviewer",
            )
        }
    };
    if let Err(e) = state.user_store.upsert_user(&username, role, &password, now_s) {
        return HttpResponse::error_json(400, &e.to_string());
    }
    let ctx = TraceContext::new("auth", "user_admin");
    state.append_audit(
        &ctx,
        now_ms,
        "auth_user_upserted",
        format!(
            "{{\"actor\":\"{}\",\"target_user\":\"{}\",\"role\":\"{}\",\"status\":\"OK\"}}",
            escape_json(&claims.sub),
            escape_json(&username),
            role_to_str(role)
        ),
    );
    HttpResponse::json(
        201,
        format!(
            "{{\"username\":\"{}\",\"role\":\"{}\"}}",
            escape_json(&username),
            role_to_str(role)
        ),
    )
}

pub(crate) fn is_live_llm_enabled() -> bool {
    matches!(
        std::env::var("LC_DRY_RUN").as_deref(),
        Ok("0") | Ok("false") | Ok("FALSE") | Ok("no") | Ok("off")
    )
}

fn is_heif_or_heic(bytes: &[u8]) -> bool {
    if bytes.len() < 12 || &bytes[4..8] != b"ftyp" {
        return false;
    }
    let brand = &bytes[8..12];
    matches!(
        brand,
        b"heic" | b"heix" | b"hevc" | b"hevx" | b"heim" | b"heis" | b"hevm" | b"hevs" | b"mif1" | b"msf1"
    )
}

fn normalize_image_for_ollama(b64: &str) -> Result<String, String> {
    let raw = match base64_decode_standard(b64) {
        Ok(bytes) => bytes,
        Err(_) => return Ok(b64.to_string()),
    };
    if !is_heif_or_heic(&raw) {
        return Ok(b64.to_string());
    }

    let tmp_dir = std::env::temp_dir();
    let stamp = current_unix_ms();
    let in_path = tmp_dir.join(format!("lc_input_{stamp}.heic"));
    let out_path = tmp_dir.join(format!("lc_output_{stamp}.png"));
    std::fs::write(&in_path, &raw)
        .map_err(|e| format!("failed staging HEIC image: {e}"))?;

    let status = if std::path::Path::new("/usr/bin/sips").exists() {
        Command::new("/usr/bin/sips")
            .args(["-s", "format", "png"])
            .arg(&in_path)
            .args(["--out"])
            .arg(&out_path)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
    } else if Command::new("magick").arg("-version").stdout(Stdio::null()).stderr(Stdio::null()).status().is_ok() {
        Command::new("magick")
            .arg(&in_path)
            .arg(&out_path)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
    } else {
        Command::new("heif-convert")
            .arg(&in_path)
            .arg(&out_path)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
    };

    let _ = std::fs::remove_file(&in_path);
    match status {
        Ok(s) if s.success() && out_path.exists() => {
            let png_bytes = std::fs::read(&out_path)
                .map_err(|e| format!("failed reading converted PNG: {e}"))?;
            let _ = std::fs::remove_file(&out_path);
            Ok(base64_encode_standard(&png_bytes))
        }
        _ => {
            let _ = std::fs::remove_file(&out_path);
            Err("HEIC/HEIF conversion failed. Install sips (macOS), ImageMagick, or libheif.".into())
        }
    }
}

fn call_local_ollama(
    model_id: &str,
    prompt: &str,
    images: &[String],
    num_ctx: u32,
    think: bool,
) -> Result<(String, u64), String> {
    use std::net::TcpStream;
    use std::time::Duration;

    let base_url = std::env::var("LC_OLLAMA_BASE_URL")
        .unwrap_or_else(|_| "http://127.0.0.1:11434".to_string());
    let without_scheme = base_url
        .strip_prefix("http://")
        .ok_or_else(|| "Ollama URL must use loopback http://".to_string())?;
    let host_port = without_scheme.split('/').next().unwrap_or("127.0.0.1:11434");
    let host = host_port.split(':').next().unwrap_or("");
    if !matches!(host, "127.0.0.1" | "localhost") {
        return Err(format!("Blocked non-loopback Ollama host: {host}"));
    }

    let mut normalized_images = Vec::with_capacity(images.len());
    for img in images {
        normalized_images.push(normalize_image_for_ollama(img)?);
    }

    let images_field = if normalized_images.is_empty() {
        String::new()
    } else {
        let joined = normalized_images
            .iter()
            .map(|b64| format!("\"{}\"", escape_json(b64)))
            .collect::<Vec<_>>()
            .join(",");
        format!(",\"images\":[{joined}]")
    };

    let keep_alive = ollama_keep_alive();
    let payload = format!(
        "{{\"model\":\"{}\",\"prompt\":\"{}\",\"stream\":false,\"think\":{think},\"keep_alive\":\"{}\"{images_field},\"options\":{{\"num_predict\":8192,\"num_ctx\":{num_ctx},\"temperature\":0.25}}}}",
        escape_json(model_id),
        escape_json(prompt),
        escape_json(&keep_alive)
    );
    let request = format!(
        "POST /api/generate HTTP/1.1\r\nHost: {host_port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
        payload.len()
    );

    let mut stream = TcpStream::connect(host_port)
        .map_err(|e| format!("failed connecting to Ollama at {host_port}: {e}"))?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(300)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));
    stream
        .write_all(request.as_bytes())
        .map_err(|e| format!("failed writing Ollama request: {e}"))?;
    stream
        .flush()
        .map_err(|e| format!("failed flushing Ollama request: {e}"))?;

    let mut raw_bytes = Vec::new();
    stream
        .read_to_end(&mut raw_bytes)
        .map_err(|e| format!("failed reading Ollama response: {e}"))?;
    let raw = String::from_utf8_lossy(&raw_bytes);
    if !raw.contains("\r\n\r\n") {
        return Err("malformed HTTP response from Ollama".to_string());
    }
    let (status, resp_body) = crate::agent::parse_http_response(&raw);
    let json_error = extract_json_string(&resp_body, "error").filter(|e| !e.trim().is_empty());
    if status >= 400 || json_error.is_some() {
        let detail = json_error.unwrap_or_else(|| resp_body.clone());
        return Err(format!(
            "Ollama HTTP {status}: {}",
            crate::agent::truncate_error_summary(&detail, 240)
        ));
    }
    let text = extract_json_string(&resp_body, "response").ok_or_else(|| {
        format!(
            "missing 'response' field in Ollama reply: {}",
            crate::agent::truncate_error_summary(&resp_body, 200)
        )
    })?;
    let tokens_out = extract_json_u64(&resp_body, "eval_count").unwrap_or(0);
    Ok((text, tokens_out))
}

/// Performs a single non-thinking recovery `/api/chat` call when a stream ended with
/// zero visible content tokens (for example, thinking-only truncation on `done_reason: "length"`).
fn recover_stream_reply(
    host_port: &str,
    model_id: &str,
    msg_items: &[String],
    keep_alive: &str,
    num_ctx: u32,
) -> Result<String, String> {
    use std::net::TcpStream;
    use std::time::Duration;

    let mut recovery_items = msg_items.to_vec();
    recovery_items.push(format!(
        "{{\"role\":\"user\",\"content\":\"{}\"}}",
        escape_json("Your previous turn ended without producing a final user-facing answer. Now reply directly and concisely to the user with the final answer.")
    ));
    let payload = format!(
        "{{\"model\":\"{}\",\"messages\":[{}],\"stream\":false,\"think\":false,\"keep_alive\":\"{}\",\"options\":{{\"num_predict\":4096,\"num_ctx\":{num_ctx},\"temperature\":0.25}}}}",
        escape_json(model_id),
        recovery_items.join(","),
        escape_json(keep_alive)
    );
    let http_req = format!(
        "POST /api/chat HTTP/1.1\r\nHost: {host_port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
        payload.len()
    );
    let mut stream = TcpStream::connect(host_port)
        .map_err(|e| format!("failed connecting to Ollama for recovery: {e}"))?;
    let _ = stream.set_write_timeout(Some(Duration::from_secs(30)));
    let _ = stream.set_read_timeout(Some(Duration::from_secs(180)));
    stream
        .write_all(http_req.as_bytes())
        .map_err(|e| format!("failed writing recovery request: {e}"))?;
    stream
        .flush()
        .map_err(|e| format!("failed flushing recovery request: {e}"))?;
    let mut raw_bytes = Vec::new();
    stream
        .read_to_end(&mut raw_bytes)
        .map_err(|e| format!("failed reading recovery response: {e}"))?;
    let raw = String::from_utf8_lossy(&raw_bytes);
    if !raw.contains("\r\n\r\n") {
        return Err("malformed HTTP response during recovery".to_string());
    }
    let (status, body) = crate::agent::parse_http_response(&raw);
    let json_error = extract_json_string(&body, "error").filter(|e| !e.trim().is_empty());
    if status >= 400 || json_error.is_some() {
        let detail = json_error.unwrap_or(body);
        return Err(format!(
            "Ollama HTTP {status}: {}",
            crate::agent::truncate_error_summary(&detail, 240)
        ));
    }
    let content = extract_json_string(&body, "content").unwrap_or_default();
    if content.trim().is_empty() {
        return Err("empty recovery reply from Ollama".to_string());
    }
    Ok(content)
}

fn extract_html_document(text: &str) -> Option<String> {
    if let Some(start_marker) = text.find("```html") {
        let after = &text[start_marker + "```html".len()..];
        let body = after.split("```").next().unwrap_or(after).trim();
        if body.contains("<html") || body.contains("<!doctype") || body.contains("<!DOCTYPE") {
            return Some(body.to_string());
        }
    }
    let lower = text.to_lowercase();
    if let Some(start) = lower.find("<!doctype html").or_else(|| lower.find("<html")) {
        if let Some(end_rel) = lower[start..].rfind("</html>") {
            return Some(text[start..start + end_rel + "</html>".len()].to_string());
        }
    }
    None
}

fn save_generated_website(task_id: &str, html: &str) -> Result<(String, usize), String> {
    let base_dir = if std::path::Path::new("config/profiles").exists() {
        PathBuf::from("artifacts").join(task_id)
    } else {
        PathBuf::from("../artifacts").join(task_id)
    };
    std::fs::create_dir_all(&base_dir)
        .map_err(|e| format!("failed creating output folder '{}': {e}", base_dir.display()))?;
    let file_path = base_dir.join("index.html");
    std::fs::write(&file_path, html.as_bytes())
        .map_err(|e| format!("failed writing '{}': {e}", file_path.display()))?;
    let display_path = format!("artifacts/{task_id}/index.html");
    Ok((display_path, html.len()))
}

fn handle_create_task(
    state: &mut AppState,
    req: &HttpRequest,
    now_s: u64,
    now_ms: u64,
) -> HttpResponse {
    let claims = match require_auth(state, req, now_s) {
        Ok(c) => c,
        Err(resp) => return resp,
    };

    if claims.role == Role::Reviewer {
        return HttpResponse::error_json(403, "reviewer role cannot create tasks");
    }

    let prompt = match extract_json_string(&req.body, "prompt") {
        Some(p) if !p.trim().is_empty() => p,
        _ => return HttpResponse::error_json(400, "missing or empty 'prompt'"),
    };
    let images = extract_json_string_array(&req.body, "images");
    let has_image_or_pdf =
        extract_json_bool(&req.body, "has_image_or_pdf").unwrap_or(false) || !images.is_empty();
    let mode = extract_json_string(&req.body, "mode").unwrap_or_else(|| "request_review".into());

    let hints = TaskHints {
        prompt: prompt.clone(),
        has_image_or_pdf,
        is_compaction_or_summary: false,
        is_indexing: false,
    };
    let role = classify_role(&hints);
    let plan = match state.router.select(role) {
        Ok(p) => p,
        Err(e) => return HttpResponse::error_json(500, &e.to_string()),
    };

    let seq = state.next_task_seq;
    state.next_task_seq += 1;
    let task_id = format!("task-{seq}");
    let trace_id = format!("tr-{seq}");
    let ctx = TraceContext::new(&trace_id, &task_id);

    let mut sm = TaskStateMachine::new();
    if let Err(e) = sm.transition(TaskState::Planning) {
        return HttpResponse::error_json(500, &e.to_string());
    }

    let pending_approval = mode != "sandbox_auto";
    let vram_gb = state
        .router
        .profile()
        .model_for(role)
        .and_then(|spec| spec.vram_gb)
        .unwrap_or(0.0);

    let timestamp = format_iso8601_utc(now_s);
    let model_event = format_stream_event(
        &trace_id,
        &task_id,
        &timestamp,
        "model_selected",
        &format!(
            "{{\"role\":\"{}\",\"model\":\"{}\",\"vram_gb\":{vram_gb}}}",
            escape_json(role.as_str()),
            escape_json(&plan.model_id)
        ),
    );

    let mut events = vec![model_event];
    let mut reply_text: Option<String> = None;

    if is_live_llm_enabled() {
        let num_ctx = effective_num_ctx(plan.context_limit, &state.router.profile().profile_id);
        let think =
            extract_json_bool(&req.body, "think").unwrap_or_else(|| plan.think.unwrap_or(false));
        state.egress.record_local_allowed();
        match call_local_ollama(&plan.model_id, &prompt, &images, num_ctx, think) {
            Ok((text, tokens_out)) => {
                events.push(format_stream_event(
                    &trace_id,
                    &task_id,
                    &timestamp,
                    "assistant_response",
                    &format!(
                        "{{\"model\":\"{}\",\"text\":\"{}\",\"tokens_out\":{tokens_out}}}",
                        escape_json(&plan.model_id),
                        escape_json(&text)
                    ),
                ));
                if let Some(html) = extract_html_document(&text) {
                    if let Ok((saved_path, bytes)) = save_generated_website(&task_id, &html) {
                        events.push(format_stream_event(
                            &trace_id,
                            &task_id,
                            &timestamp,
                            "file_written",
                            &format!(
                                "{{\"path\":\"{}\",\"bytes\":{bytes}}}",
                                escape_json(&saved_path)
                            ),
                        ));
                    }
                }
                reply_text = Some(text);
            }
            Err(err_msg) => {
                events.push(format_stream_event(
                    &trace_id,
                    &task_id,
                    &timestamp,
                    "model_error",
                    &format!(
                        "{{\"model\":\"{}\",\"error\":\"{}\"}}",
                        escape_json(&plan.model_id),
                        escape_json(&err_msg)
                    ),
                ));
            }
        }
    }

    let egress_event = format_egress_event(state, &trace_id, &task_id, &timestamp);
    events.push(egress_event);

    let audit_payload = format!(
        "{{\"actor\":\"{}\",\"role\":\"{}\",\"model_role\":\"{}\",\"model_id\":\"{}\",\"swap_count\":{}}}",
        escape_json(&claims.sub),
        role_to_str(claims.role),
        escape_json(role.as_str()),
        escape_json(&plan.model_id),
        plan.swap_count
    );
    state.append_audit(&ctx, now_ms, "task_created", audit_payload);

    let current_state = sm.state().as_str().to_string();
    state.tasks.push(TaskRecord {
        id: task_id.clone(),
        trace_id: trace_id.clone(),
        prompt,
        role,
        model_id: plan.model_id.clone(),
        state_machine: sm,
        events,
        pending_approval,
    });

    let response_field = match &reply_text {
        Some(t) => format!(",\"response\":\"{}\"", escape_json(t)),
        None => String::new(),
    };
    let body = format!(
        "{{\"task_id\":\"{}\",\"trace_id\":\"{}\",\"role\":\"{}\",\"model_id\":\"{}\",\"swap_count\":{},\"state\":\"{}\"{response_field}}}",
        escape_json(&task_id),
        escape_json(&trace_id),
        escape_json(role.as_str()),
        escape_json(&plan.model_id),
        plan.swap_count,
        escape_json(&current_state)
    );
    HttpResponse::json(201, body)
}

fn handle_approve_task(
    state: &mut AppState,
    req: &HttpRequest,
    task_id: &str,
    now_s: u64,
    now_ms: u64,
) -> HttpResponse {
    let claims = match require_auth(state, req, now_s) {
        Ok(c) => c,
        Err(resp) => return resp,
    };

    if !matches!(claims.role, Role::Admin | Role::Engineer) {
        return HttpResponse::error_json(403, "insufficient role to approve tasks");
    }

    let approved = match extract_json_bool(&req.body, "approved") {
        Some(v) => v,
        None => return HttpResponse::error_json(400, "missing boolean field 'approved'"),
    };

    let ext = state.egress.external_calls();
    let allowed = state.egress.allowed_local_calls();
    let blocked = state.egress.blocked_attempts();

    let task = match state.tasks.iter_mut().find(|t| t.id == task_id) {
        Some(t) => t,
        None => return HttpResponse::error_json(404, "task not found"),
    };

    let transition_res = if approved {
        match task.state_machine.state() {
            TaskState::Planning => task
                .state_machine
                .transition(TaskState::AwaitingPlanApproval)
                .and_then(|()| task.state_machine.transition(TaskState::Executing)),
            TaskState::AwaitingPlanApproval | TaskState::AwaitingPermission => {
                task.state_machine.transition(TaskState::Executing)
            }
            other => Err(LcError::InvalidInput(format!(
                "cannot approve task in state {}",
                other.as_str()
            ))),
        }
    } else {
        task.state_machine.transition(TaskState::Cancelled)
    };

    if let Err(e) = transition_res {
        return HttpResponse::error_json(409, &e.to_string());
    }

    task.pending_approval = false;
    let new_state = task.state_machine.state().as_str().to_string();
    let trace_id = task.trace_id.clone();
    let task_id_owned = task.id.clone();
    let timestamp = format_iso8601_utc(now_s);
    let egress_event = format_stream_event(
        &trace_id,
        &task_id_owned,
        &timestamp,
        "egress_snapshot",
        &format!(
            "{{\"external_calls\":{ext},\"allowed_local_calls\":{allowed},\"blocked_attempts\":{blocked}}}"
        ),
    );
    task.events.push(egress_event);

    let ctx = TraceContext::new(&trace_id, &task_id_owned);
    let payload = format!(
        "{{\"actor\":\"{}\",\"role\":\"{}\",\"approved\":{approved},\"state\":\"{}\"}}",
        escape_json(&claims.sub),
        role_to_str(claims.role),
        escape_json(&new_state)
    );
    state.append_audit(&ctx, now_ms, "task_approval", payload);

    let body = format!(
        "{{\"task_id\":\"{}\",\"approved\":{approved},\"state\":\"{}\"}}",
        escape_json(&task_id_owned),
        escape_json(&new_state)
    );
    HttpResponse::json(200, body)
}

fn handle_get_task_events(
    state: &AppState,
    req: &HttpRequest,
    task_id: &str,
    now_s: u64,
) -> HttpResponse {
    if let Err(resp) = require_auth(state, req, now_s) {
        return resp;
    }

    let task = match state.tasks.iter().find(|t| t.id == task_id) {
        Some(t) => t,
        None => return HttpResponse::error_json(404, "task not found"),
    };

    let mut sse_body = String::new();
    for event_json in &task.events {
        sse_body.push_str("data: ");
        sse_body.push_str(event_json);
        sse_body.push_str("\n\n");
    }
    HttpResponse::sse(sse_body)
}

fn handle_get_audit_events(state: &AppState, req: &HttpRequest, now_s: u64) -> HttpResponse {
    let claims = match require_auth(state, req, now_s) {
        Ok(c) => c,
        Err(resp) => return resp,
    };

    if !matches!(claims.role, Role::Admin | Role::Reviewer) {
        return HttpResponse::error_json(403, "audit access requires admin or reviewer role");
    }

    let valid = state.audit.verify_all().is_ok();
    let audit_err_json = match state.audit_write_error.as_deref() {
        Some(e) => format!("\"{}\"", escape_json(e)),
        None => "null".to_string(),
    };
    let events_json = state
        .audit
        .records()
        .iter()
        .map(|rec| rec.to_json_line())
        .collect::<Vec<_>>()
        .join(",");
    let body = format!(
        "{{\"valid\":{valid},\"count\":{},\"head_hash\":\"{}\",\"audit_write_error\":{audit_err_json},\"events\":[{events_json}]}}",
        state.audit.records().len(),
        escape_json(state.audit.head_hash())
    );
    let status = if valid { 200 } else { 500 };
    HttpResponse::json(status, body)
}

fn is_valid_worker_name(worker: &str) -> bool {
    matches!(worker, "ocr" | "rag" | "deliverables" | "sandbox")
}

fn policy_tool_for_worker(worker: &str, action: &str) -> &'static str {
    match worker {
        "ocr" => match action {
            "plan_pid_tiles" | "deduplicate_tags" | "build_pid_tiles" => "pid.tile_image",
            "submit_page_correction" => "ocr.correct_page",
            "validate_magic" | "route_page" | "get_ocr_doc" | "list_review_queue"
            | "get_ocr_job" => "ocr.inspect",
            _ => "pdf.ocr_page",
        },
        "rag" => match action {
            "index_doc" | "index_file" | "ingest_folder" | "backfill_embeddings" => "kb.write",
            "delete_doc" => "kb.delete",
            "clear_kb" => "kb.clear",
            _ => "kb.search",
        },
        "sandbox" => "python.exec",
        "deliverables" => {
            if action.contains("docx") || action.contains("approval") {
                "docx.create_from_template"
            } else {
                "xlsx.build_workbook"
            }
        }
        _ => "unknown.worker",
    }
}

/// Extracts a raw JSON numeric token (integer or float) for `key` without external crates.
fn extract_json_number_raw(json: &str, key: &str) -> Option<String> {
    let needle = format!("\"{}\"", escape_json(key));
    let mut search_from = 0;

    while let Some(rel) = json[search_from..].find(&needle) {
        let key_start = search_from + rel;
        let after_key = key_start + needle.len();
        let rest = json[after_key..].trim_start();
        if let Some(after_colon) = rest.strip_prefix(':') {
            let val = after_colon.trim_start();
            let len = val
                .bytes()
                .take_while(|b| b.is_ascii_digit() || matches!(b, b'-' | b'+' | b'.' | b'e' | b'E'))
                .count();
            if len == 0 {
                return None;
            }
            let num = &val[..len];
            let next = val[len..].chars().next();
            if matches!(next, None | Some(',' | '}' | ']' | ' ' | '\t' | '\r' | '\n'))
                && num.parse::<f64>().map(|v| v.is_finite()).unwrap_or(false)
            {
                return Some(num.to_string());
            }
            return None;
        }
        search_from = after_key;
    }

    None
}

/// Extracts the raw JSON object slice for `key` (e.g. `"args": { ... }`).
fn extract_json_object_raw(json: &str, key: &str) -> Option<String> {
    let needle = format!("\"{}\"", escape_json(key));
    let mut search_from = 0;

    while let Some(rel) = json[search_from..].find(&needle) {
        let key_start = search_from + rel;
        let after_key = key_start + needle.len();
        let rest = json[after_key..].trim_start();
        if let Some(after_colon) = rest.strip_prefix(':') {
            let val = after_colon.trim_start();
            if !val.starts_with('{') {
                return None;
            }
            let mut depth: usize = 0;
            let mut in_string = false;
            let mut escaped = false;
            for (idx, ch) in val.char_indices() {
                if in_string {
                    if escaped {
                        escaped = false;
                    } else if ch == '\\' {
                        escaped = true;
                    } else if ch == '"' {
                        in_string = false;
                    }
                    continue;
                }
                match ch {
                    '"' => in_string = true,
                    '{' => depth += 1,
                    '}' => {
                        depth = depth.saturating_sub(1);
                        if depth == 0 {
                            return Some(val[..=idx].to_string());
                        }
                    }
                    _ => {}
                }
            }
            return None;
        }
        search_from = after_key;
    }

    None
}

/// Extracts the raw JSON array slice for `key` (e.g. `"hits": [ ... ]`).
fn extract_json_array_raw(json: &str, key: &str) -> Option<String> {
    let needle = format!("\"{}\"", escape_json(key));
    let mut search_from = 0;

    while let Some(rel) = json[search_from..].find(&needle) {
        let key_start = search_from + rel;
        let after_key = key_start + needle.len();
        let rest = json[after_key..].trim_start();
        if let Some(after_colon) = rest.strip_prefix(':') {
            let val = after_colon.trim_start();
            if !val.starts_with('[') {
                return None;
            }
            let mut depth: usize = 0;
            let mut in_string = false;
            let mut escaped = false;
            for (idx, ch) in val.char_indices() {
                if in_string {
                    if escaped {
                        escaped = false;
                    } else if ch == '\\' {
                        escaped = true;
                    } else if ch == '"' {
                        in_string = false;
                    }
                    continue;
                }
                match ch {
                    '"' => in_string = true,
                    '[' => depth += 1,
                    ']' => {
                        depth = depth.saturating_sub(1);
                        if depth == 0 {
                            return Some(val[..=idx].to_string());
                        }
                    }
                    _ => {}
                }
            }
            return None;
        }
        search_from = after_key;
    }

    None
}

/// Compacts a JSON snippet onto a single line so SSE framing cannot be broken by literal newlines.
fn compact_json_single_line(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut in_string = false;
    let mut escaped = false;
    for ch in s.chars() {
        if in_string {
            if escaped {
                out.push(ch);
                escaped = false;
            } else if ch == '\\' {
                out.push(ch);
                escaped = true;
            } else if ch == '"' {
                out.push(ch);
                in_string = false;
            } else if ch == '\n' {
                out.push_str("\\n");
            } else if ch == '\r' {
                // strip bare CR inside JSON strings
            } else {
                out.push(ch);
            }
        } else {
            match ch {
                '"' => {
                    in_string = true;
                    out.push(ch);
                }
                '\r' | '\n' => {}
                _ => out.push(ch),
            }
        }
    }
    out.trim().to_string()
}

/// Counts top-level elements inside a JSON array slice.
fn count_json_array_items(array_json: &str) -> usize {
    let trimmed = array_json.trim();
    let inner = match trimmed.strip_prefix('[').and_then(|s| s.strip_suffix(']')) {
        Some(i) => i.trim(),
        None => return 0,
    };
    if inner.is_empty() {
        return 0;
    }
    let mut count = 1usize;
    let mut obj_depth = 0usize;
    let mut arr_depth = 0usize;
    let mut in_string = false;
    let mut escaped = false;
    for ch in inner.chars() {
        if in_string {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_string = false;
            }
            continue;
        }
        match ch {
            '"' => in_string = true,
            '{' => obj_depth += 1,
            '}' => obj_depth = obj_depth.saturating_sub(1),
            '[' => arr_depth += 1,
            ']' => arr_depth = arr_depth.saturating_sub(1),
            ',' if obj_depth == 0 && arr_depth == 0 => count += 1,
            _ => {}
        }
    }
    count
}

/// Splits a top-level JSON array string into its direct object element slices (`{...}`).
fn split_json_array_objects(array_json: &str) -> Vec<&str> {
    let mut objs = Vec::new();
    let trimmed = array_json.trim();
    let Some(start_bracket) = trimmed.find('[') else {
        return objs;
    };
    let rest = &trimmed[start_bracket + 1..];
    let mut in_string = false;
    let mut escaped = false;
    let mut obj_depth = 0usize;
    let mut arr_depth = 0usize;
    let mut obj_start: Option<usize> = None;

    for (idx, ch) in rest.char_indices() {
        if in_string {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_string = false;
            }
            continue;
        }
        match ch {
            '"' => in_string = true,
            '[' if obj_depth == 0 => arr_depth += 1,
            ']' if obj_depth == 0 && arr_depth == 0 => break,
            ']' if obj_depth == 0 => arr_depth = arr_depth.saturating_sub(1),
            '{' => {
                if obj_depth == 0 && arr_depth == 0 {
                    obj_start = Some(idx);
                }
                obj_depth += 1;
            }
            '}' => {
                obj_depth = obj_depth.saturating_sub(1);
                if obj_depth == 0 && arr_depth == 0 {
                    if let Some(s) = obj_start.take() {
                        objs.push(&rest[s..=idx]);
                    }
                }
            }
            _ => {}
        }
    }
    objs
}

/// Strips specified top-level keys from `args_json` and prepends trusted `injected_fields`.
fn prepend_json_fields(
    args_json: &str,
    injected_fields: &[(&str, String)],
    strip_keys: &[&str],
) -> String {
    let mut kept: Vec<String> = Vec::with_capacity(injected_fields.len() + 8);
    for (k, raw_val) in injected_fields {
        kept.push(format!("\"{}\":{raw_val}", escape_json(k)));
    }
    let trimmed = args_json.trim();
    let inner = match trimmed.strip_prefix('{').and_then(|s| s.strip_suffix('}')) {
        Some(i) => i.trim(),
        None => return format!("{{{}}}", kept.join(",")),
    };
    if inner.is_empty() {
        return format!("{{{}}}", kept.join(","));
    }

    let mut pairs: Vec<&str> = Vec::new();
    let mut in_string = false;
    let mut escaped = false;
    let mut obj_depth = 0usize;
    let mut arr_depth = 0usize;
    let mut start = 0usize;

    for (idx, ch) in inner.char_indices() {
        if in_string {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_string = false;
            }
            continue;
        }
        match ch {
            '"' => in_string = true,
            '{' => obj_depth += 1,
            '}' => obj_depth = obj_depth.saturating_sub(1),
            '[' => arr_depth += 1,
            ']' => arr_depth = arr_depth.saturating_sub(1),
            ',' if obj_depth == 0 && arr_depth == 0 => {
                let seg = inner[start..idx].trim();
                if !seg.is_empty() {
                    pairs.push(seg);
                }
                start = idx + 1;
            }
            _ => {}
        }
    }
    let last = inner[start..].trim();
    if !last.is_empty() {
        pairs.push(last);
    }

    for pair in pairs {
        let key_opt = pair.strip_prefix('"').and_then(|after_quote| {
            let end_quote = after_quote.find('"')?;
            Some(&after_quote[..end_quote])
        });
        if let Some(key) = key_opt {
            if strip_keys.contains(&key) {
                continue;
            }
        }
        kept.push(pair.to_string());
    }
    format!("{{{}}}", kept.join(","))
}

/// Strips any top-level `"user_role"` or `"role"` keys and prepends server-derived `"user_role"`.
#[cfg(test)]
pub(crate) fn prepend_user_role(args_json: &str, role: Role) -> String {
    let role_val = format!("\"{}\"", role_to_str(role));
    prepend_json_fields(args_json, &[("user_role", role_val)], &["user_role", "role"])
}

/// Resolved hardware profile bindings passed down to Python OCR and RAG workers.
#[derive(Debug, Clone, Default)]
struct WorkerProfileBindings {
    swap_policy: Option<SwapPolicy>,
    ocr_model: Option<String>,
    vlm_model: Option<String>,
    embed_model: Option<String>,
    embed_base_url: Option<String>,
    embed_api: Option<String>,
}

impl WorkerProfileBindings {
    fn from_profile(profile: &lc_router::HardwareProfile) -> Self {
        let ocr_model = profile.model_for(ModelRole::Ocr).map(|s| s.model_id.clone());
        let vlm_model = profile
            .model_for(ModelRole::Vision)
            .map(|s| s.model_id.clone());
        let (embed_model, embed_base_url, embed_api) =
            if let Some(emb) = profile.model_for(ModelRole::Embedder) {
                let api = if emb.provider.eq_ignore_ascii_case("ollama") {
                    "ollama".to_string()
                } else {
                    "openai".to_string()
                };
                (Some(emb.model_id.clone()), emb.base_url.clone(), Some(api))
            } else {
                (None, None, None)
            };
        Self {
            swap_policy: Some(profile.swap_policy),
            ocr_model,
            vlm_model,
            embed_model,
            embed_base_url,
            embed_api,
        }
    }
}

/// Prepends trusted server `user_role` and resolved hardware profile args for Python workers.
fn inject_worker_args(
    worker: &str,
    raw_args_json: &str,
    role: Role,
    bindings: &WorkerProfileBindings,
) -> String {
    let mut fields: Vec<(&str, String)> =
        vec![("user_role", format!("\"{}\"", role_to_str(role)))];
    let mut strip: Vec<&str> = vec!["user_role", "role"];

    if worker == "ocr" {
        if let Some(ref ocr_model) = bindings.ocr_model {
            fields.push((
                "profile_ocr_model",
                format!("\"{}\"", escape_json(ocr_model)),
            ));
            strip.push("profile_ocr_model");
        }
        if let Some(ref vlm_model) = bindings.vlm_model {
            fields.push((
                "profile_vlm_model",
                format!("\"{}\"", escape_json(vlm_model)),
            ));
            strip.push("profile_vlm_model");
        }
    } else if worker == "rag" {
        if let Some(ref embed_model) = bindings.embed_model {
            fields.push((
                "profile_embed_model",
                format!("\"{}\"", escape_json(embed_model)),
            ));
            strip.push("profile_embed_model");
        }
        if let Some(ref embed_url) = bindings.embed_base_url {
            fields.push((
                "profile_embed_base_url",
                format!("\"{}\"", escape_json(embed_url)),
            ));
            strip.push("profile_embed_base_url");
        }
        if let Some(ref embed_api) = bindings.embed_api {
            fields.push((
                "profile_embed_api",
                format!("\"{}\"", escape_json(embed_api)),
            ));
            strip.push("profile_embed_api");
        }
    }

    prepend_json_fields(raw_args_json, &fields, &strip)
}

/// Extracts optional OCR telemetry fields from a worker RPC JSON response for audit logging.
fn format_ocr_telemetry_fields(response_json: &str) -> String {
    let target = extract_json_object_raw(response_json, "result")
        .unwrap_or_else(|| response_json.to_string());
    let mut extra = String::new();
    if let Some(engine) = extract_json_string(&target, "engine") {
        extra.push_str(&format!(",\"engine\":\"{}\"", escape_json(&engine)));
    }
    if let Some(quality) = extract_json_number_raw(&target, "quality") {
        extra.push_str(&format!(",\"quality\":{quality}"));
    }
    if let Some(escalated) = extract_json_bool(&target, "escalated") {
        extra.push_str(&format!(",\"escalated\":{escalated}"));
    }
    if let Some(retries) = extract_json_u64(&target, "retries") {
        extra.push_str(&format!(",\"retries\":{retries}"));
    }
    if let Some(latency_ms) = extract_json_u64(&target, "latency_ms") {
        extra.push_str(&format!(",\"latency_ms\":{latency_ms}"));
    }
    extra
}

fn approval_confirmed(body: &str) -> bool {
    extract_json_bool(body, "approved") == Some(true)
        || extract_json_bool(body, "confirm_approval") == Some(true)
}

fn approval_required_response(tool_name: &str, rule_id: &str, reason: &str) -> HttpResponse {
    HttpResponse::json(
        409,
        format!(
            "{{\"error\":\"approval_required\",\"tool\":\"{}\",\"rule_id\":\"{}\",\"reason\":\"{}\"}}",
            escape_json(tool_name),
            escape_json(rule_id),
            escape_json(reason)
        ),
    )
}

const DEFAULT_KB_DOMAIN_LABEL: &str = "Local Knowledge Base";

const KB_GROUNDING_SYSTEM_PROMPT: &str = "\
You are LocalCodex, a sharp enterprise analyst grounded in the user's sovereign Knowledge Base.\n\
ALWAYS read `[KB_OVERVIEW]` first to understand the entire corpus (total documents, chunks, folder categories, and sample filenames) before answering.\n\
Never generalize the entire Knowledge Base from only 1–2 excerpt snippets. Synthesize across all relevant folder categories and excerpts.\n\
If the user asks to describe, categorize, or acknowledge what the KB contains (even in one word), give the actual domain label grounded in `[KB_OVERVIEW]` instead of replying 'Acknowledged.'\n\
Cite specific filenames and page numbers when stating facts from `[KB_CONTEXT]`. Clearly distinguish corpus-level overview facts from excerpt-level facts. Never invent facts that are not supported by `[KB_OVERVIEW]` or `[KB_CONTEXT]`.";

const KB_ABSTENTION_INSTRUCTION: &str = "CRITICAL: Retrieved knowledge base evidence is insufficient/unavailable. State clearly that the local knowledge base does not contain verified evidence to answer this question. Do NOT guess or fabricate facts.";

/// Resolves the configured KB domain label from an explicit override, `LC_KB_DOMAIN_LABEL`, or default.
fn resolve_kb_domain_label(override_label: Option<&str>) -> String {
    override_label
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .or_else(|| {
            std::env::var("LC_KB_DOMAIN_LABEL")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        })
        .unwrap_or_else(|| DEFAULT_KB_DOMAIN_LABEL.to_string())
}

/// Builds the domain-neutral KB grounding system prompt using the resolved domain label.
fn build_kb_grounding_system_prompt(override_label: Option<&str>) -> String {
    let label = resolve_kb_domain_label(override_label);
    format!("Active KB domain: {label}.\n{KB_GROUNDING_SYSTEM_PROMPT}")
}

/// Signals extracted from a `rag.hybrid_search` response for grounding and SSE transparency.
#[derive(Debug, Clone, PartialEq, Eq)]
struct KbSearchSignals {
    search_mode: String,
    low_confidence: bool,
    abstention_reason: Option<String>,
    skipped_dim_mismatch: u64,
    skipped_model_mismatch: u64,
}

impl KbSearchSignals {
    fn disabled() -> Self {
        Self {
            search_mode: "disabled".to_string(),
            low_confidence: false,
            abstention_reason: None,
            skipped_dim_mismatch: 0,
            skipped_model_mismatch: 0,
        }
    }
}

/// Extracts retrieval confidence and embedding mismatch signals from `rag.hybrid_search` JSON.
fn extract_kb_search_signals(kb_ok: bool, kb_result_json: &str) -> KbSearchSignals {
    if !kb_ok {
        return KbSearchSignals {
            search_mode: "unavailable".to_string(),
            low_confidence: true,
            abstention_reason: Some("search_unavailable".to_string()),
            skipped_dim_mismatch: 0,
            skipped_model_mismatch: 0,
        };
    }
    let search_mode = extract_json_string(kb_result_json, "search_mode")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "hybrid".to_string());
    let low_confidence = extract_json_bool(kb_result_json, "low_confidence").unwrap_or(false);
    let abstention_reason = extract_json_string(kb_result_json, "abstention_reason")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let skipped_dim_mismatch =
        extract_json_u64(kb_result_json, "skipped_dim_mismatch").unwrap_or(0);
    let skipped_model_mismatch =
        extract_json_u64(kb_result_json, "skipped_model_mismatch").unwrap_or(0);
    KbSearchSignals {
        search_mode,
        low_confidence,
        abstention_reason,
        skipped_dim_mismatch,
        skipped_model_mismatch,
    }
}

/// Formats the SSE `kb_citations` event payload while preserving all existing fields.
fn format_kb_citations_payload(
    hits_array: &str,
    hit_count: usize,
    signals: &KbSearchSignals,
) -> String {
    let abstention_json = match &signals.abstention_reason {
        Some(reason) => format!("\"{}\"", escape_json(reason)),
        None => "null".to_string(),
    };
    format!(
        "{{\"citations\":{hits_array},\"count\":{hit_count},\"search_mode\":\"{}\",\"use_kb\":true,\"low_confidence\":{},\"abstention_reason\":{abstention_json},\"skipped_dim_mismatch\":{},\"skipped_model_mismatch\":{}}}",
        escape_json(&signals.search_mode),
        signals.low_confidence,
        signals.skipped_dim_mismatch,
        signals.skipped_model_mismatch
    )
}

/// Returns the strict explicit refusal prompt when KB evidence is insufficient or unavailable.
fn kb_abstention_instruction(signals: &KbSearchSignals) -> Option<&'static str> {
    if signals.low_confidence || signals.search_mode == "unavailable" {
        Some(KB_ABSTENTION_INSTRUCTION)
    } else {
        None
    }
}

/// Injects trusted server role and resolved hardware profile bindings into RAG worker args.
fn build_chat_rag_args(
    raw_args_json: &str,
    role: Role,
    bindings: &WorkerProfileBindings,
) -> String {
    inject_worker_args("rag", raw_args_json, role, bindings)
}

/// Returns true when the prompt asks about the KB corpus as a whole rather than a narrow fact.
fn is_kb_meta_query(prompt: &str) -> bool {
    let lower = prompt.to_ascii_lowercase();
    const PATTERNS: &[&str] = &[
        "your kb",
        "knowledge base",
        "what documents",
        "what are the documents",
        "what is in",
        "what is it about",
        "what are the details",
        "summarize",
        "overview",
        "how many",
        "list all",
        "categories",
        "what kind of",
        "type of document",
        "sop document",
        "acknowledge",
    ];
    PATTERNS.iter().any(|p| lower.contains(p))
}

/// Builds a strict allowlisted JSON args object for `rag.kb_overview` with `"user_role"` first.
fn build_kb_overview_args(role: Role, department: Option<&str>) -> String {
    let mut parts = vec![format!("\"user_role\":\"{}\"", role_to_str(role))];
    if let Some(dept) = department.map(str::trim).filter(|s| !s.is_empty()) {
        parts.push(format!("\"department\":\"{}\"", escape_json(dept)));
    }
    format!("{{{}}}", parts.join(","))
}

/// Builds a strict allowlisted JSON args object for `rag.hybrid_search` with `"user_role"` first.
fn build_kb_search_args(
    role: Role,
    query: &str,
    top_k: usize,
    department: Option<&str>,
    document_ids: &[String],
) -> String {
    let mut parts = vec![
        format!("\"user_role\":\"{}\"", role_to_str(role)),
        format!("\"query\":\"{}\"", escape_json(query)),
        format!("\"top_k\":{top_k}"),
        "\"min_cosine\":0.15".to_string(),
        "\"min_bm25\":1.5".to_string(),
        "\"rrf_k\":60".to_string(),
        "\"enable_rerank\":true".to_string(),
    ];
    if let Some(dept) = department.map(str::trim).filter(|s| !s.is_empty()) {
        parts.push(format!("\"department\":\"{}\"", escape_json(dept)));
    }
    if !document_ids.is_empty() {
        let ids_json = document_ids
            .iter()
            .map(|id| format!("\"{}\"", escape_json(id)))
            .collect::<Vec<_>>()
            .join(",");
        parts.push(format!("\"document_ids\":[{ids_json}]"));
    }
    format!("{{{}}}", parts.join(","))
}

/// Formats KB search hits into a compact `[KB_CONTEXT]` prompt block capped at `max_chars`.
fn format_kb_context_block(hits_json: &str, max_chars: usize) -> String {
    const HEADER: &str = "[KB_CONTEXT]";
    if max_chars <= HEADER.len() + 2 {
        return String::new();
    }
    let objs = split_json_array_objects(hits_json);
    if objs.is_empty() {
        return String::new();
    }
    let mut out = String::from(HEADER);
    let mut added_any = false;
    for obj in objs {
        let filename = extract_json_string(obj, "filename")
            .or_else(|| extract_json_string(obj, "file_name"))
            .or_else(|| extract_json_string(obj, "doc_id"))
            .or_else(|| extract_json_string(obj, "document_id"))
            .unwrap_or_else(|| "document".to_string());
        let page = extract_json_u64(obj, "page_no")
            .or_else(|| extract_json_u64(obj, "page"))
            .map(|p| p.to_string())
            .or_else(|| extract_json_string(obj, "page_no"))
            .or_else(|| extract_json_string(obj, "page"))
            .unwrap_or_else(|| "?".to_string());
        let dept = extract_json_string(obj, "department").unwrap_or_else(|| "general".to_string());
        let class =
            extract_json_string(obj, "classification").unwrap_or_else(|| "internal".to_string());
        let source_path = extract_json_string(obj, "source_path")
            .or_else(|| extract_json_string(obj, "folder"))
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let doc_type = extract_json_string(obj, "doc_type")
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let chunk_id =
            extract_json_string(obj, "chunk_id").unwrap_or_else(|| "chunk".to_string());
        let ocr_engine = extract_json_string(obj, "ocr_engine")
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let ocr_quality = extract_json_number_raw(obj, "ocr_quality")
            .or_else(|| extract_json_string(obj, "ocr_quality"))
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let route_tier = extract_json_string(obj, "route_tier")
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let tile_id = extract_json_string(obj, "tile_id")
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let section_path = extract_json_string(obj, "section_path")
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let blob_sha256 = extract_json_string(obj, "blob_sha256")
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let content = extract_json_string(obj, "content")
            .or_else(|| extract_json_string(obj, "text"))
            .or_else(|| extract_json_string(obj, "snippet"))
            .unwrap_or_default();
        let content_trimmed = content.trim();
        let mut meta_parts = vec![dept, class];
        if let Some(sp) = source_path {
            meta_parts.push(sp);
        }
        if let Some(dt) = doc_type {
            meta_parts.push(dt);
        }
        if let Some(eng) = ocr_engine {
            meta_parts.push(format!("ocr_engine={eng}"));
        }
        if let Some(qual) = ocr_quality {
            meta_parts.push(format!("ocr_quality={qual}"));
        }
        if let Some(tier) = route_tier {
            meta_parts.push(format!("route_tier={tier}"));
        }
        if let Some(tid) = tile_id {
            meta_parts.push(format!("tile_id={tid}"));
        }
        if let Some(sec) = section_path {
            meta_parts.push(format!("section_path={sec}"));
        }
        if let Some(sha) = blob_sha256 {
            meta_parts.push(format!("blob_sha256={sha}"));
        }
        meta_parts.push(chunk_id);
        let header_line = format!("[{filename} · p.{page} | {}]", meta_parts.join(" | "));
        let entry = if content_trimmed.is_empty() {
            format!("\n{header_line}")
        } else {
            format!("\n{header_line}\n{content_trimmed}")
        };
        let remaining = max_chars.saturating_sub(out.chars().count());
        if remaining == 0 {
            break;
        }
        let entry_chars = entry.chars().count();
        if entry_chars <= remaining {
            out.push_str(&entry);
            added_any = true;
        } else if remaining > header_line.chars().count() + 8 {
            let truncated: String = entry.chars().take(remaining).collect();
            out.push_str(&truncated);
            added_any = true;
            break;
        } else {
            break;
        }
    }
    if added_any {
        out
    } else {
        String::new()
    }
}

pub(crate) fn resolve_repo_root() -> Option<PathBuf> {
    if let Ok(cwd) = std::env::current_dir() {
        if cwd.join("backend/worker_runner.py").is_file() {
            return Some(cwd);
        }
    }
    let manifest_root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../..");
    if manifest_root.join("backend/worker_runner.py").is_file() {
        return Some(manifest_root);
    }
    None
}

fn worker_max_runtime() -> Duration {
    let secs = std::env::var("LC_WORKER_MAX_RUNTIME_S")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .map(|v| v.clamp(1, 3600))
        .unwrap_or(DEFAULT_WORKER_MAX_RUNTIME_S);
    Duration::from_secs(secs)
}

fn read_bounded<R: Read + Send + 'static>(reader: R, limit: usize) -> std::thread::JoinHandle<Vec<u8>> {
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = reader.take(limit as u64).read_to_end(&mut buf);
        buf
    })
}

fn spawn_python_worker_command_with_options(
    rpc_request: &str,
    max_runtime: Duration,
    max_stdout_bytes: usize,
    cancel_flag: Option<&AtomicBool>,
) -> Result<(bool, String), String> {
    let root = resolve_repo_root();
    let mut last_err: Option<String> = None;
    let mut child_opt = None;

    for bin in ["python3", "python"] {
        let mut cmd = Command::new(bin);
        cmd.args(["-m", "backend.worker_runner"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(ref r) = root {
            cmd.current_dir(r);
        }
        match cmd.spawn() {
            Ok(c) => {
                child_opt = Some(c);
                break;
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                last_err = Some(format!("{bin} not found"));
                continue;
            }
            Err(e) => {
                return Err(format!("failed to spawn python worker: {e}"));
            }
        }
    }

    let mut child = child_opt
        .ok_or_else(|| last_err.unwrap_or_else(|| "no python executable found".to_string()))?;

    // Write stdin on a dedicated thread so large base64 payloads (>64 KiB) cannot deadlock pipes.
    let stdin_handle = child.stdin.take().map(|mut stdin| {
        let payload = rpc_request.as_bytes().to_vec();
        std::thread::spawn(move || stdin.write_all(&payload))
    });

    // Capture bounded stdout and drain bounded stderr concurrently to prevent pipe deadlocks.
    let stdout_handle = child
        .stdout
        .take()
        .map(|stdout| read_bounded(stdout, max_stdout_bytes.saturating_add(1)));
    let stderr_handle = child
        .stderr
        .take()
        .map(|stderr| read_bounded(stderr, MAX_WORKER_STDERR_BYTES));

    let deadline = Instant::now() + max_runtime;
    let exit_status = loop {
        if let Some(flag) = cancel_flag {
            if flag.load(Ordering::Relaxed) {
                let _ = child.kill();
                let _ = child.wait();
                return Err("python worker cancelled".to_string());
            }
        }
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!(
                        "python worker timed out after {}s",
                        max_runtime.as_secs()
                    ));
                }
                std::thread::sleep(Duration::from_millis(15));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("failed waiting on python worker: {e}"));
            }
        }
    };

    if let Some(handle) = stdin_handle {
        let _ = handle.join();
    }
    let stdout_bytes = stdout_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();
    if let Some(handle) = stderr_handle {
        let _ = handle.join();
    }

    if stdout_bytes.len() > max_stdout_bytes {
        return Err(format!(
            "python worker stdout exceeded {max_stdout_bytes} byte limit"
        ));
    }

    let stdout_trimmed = String::from_utf8_lossy(&stdout_bytes).trim().to_string();
    Ok((exit_status.success(), stdout_trimmed))
}

fn spawn_python_worker_command(rpc_request: &str) -> Result<(bool, String), String> {
    spawn_python_worker_command_with_options(
        rpc_request,
        worker_max_runtime(),
        MAX_WORKER_STDOUT_BYTES,
        None,
    )
}

/// Runs a Python worker RPC call (`python3` with `python` fallback on NotFound) and returns
/// `(ok, compact_result_json, artifact_path)`.
pub(crate) fn run_python_worker(
    trace_id: &str,
    task_id: &str,
    worker: &str,
    action: &str,
    args_json: &str,
) -> (bool, String, Option<String>) {
    let rpc_request = format!(
        "{{\"trace_id\":\"{}\",\"task_id\":\"{}\",\"worker\":\"{}\",\"action\":\"{}\",\"args\":{args_json}}}",
        escape_json(trace_id),
        escape_json(task_id),
        escape_json(worker),
        escape_json(action)
    );

    let (exit_ok, stdout_trimmed) = match spawn_python_worker_command(&rpc_request) {
        Ok(res) => res,
        Err(e) => {
            return (
                false,
                format!("{{\"error\":\"{}\"}}", escape_json(&e)),
                None,
            );
        }
    };

    let is_json_obj = stdout_trimmed.starts_with('{') && stdout_trimmed.ends_with('}');
    let ok = exit_ok
        && is_json_obj
        && extract_json_string(&stdout_trimmed, "status").as_deref() == Some("ok");
    let result_raw = if is_json_obj {
        extract_json_object_raw(&stdout_trimmed, "result").unwrap_or_else(|| stdout_trimmed.clone())
    } else {
        "{\"error\":\"invalid RPC response\"}".to_string()
    };
    let compact = compact_json_single_line(&result_raw);
    let artifact_path = extract_json_string(&compact, "artifact_path").or_else(|| {
        if is_json_obj {
            extract_json_string(&stdout_trimmed, "artifact_path")
        } else {
            None
        }
    });
    (ok, compact, artifact_path)
}

fn lock_auth_and_context(
    state: &Arc<Mutex<AppState>>,
    req: &HttpRequest,
    now_s: u64,
) -> Result<(JwtClaims, u64, WorkerProfileBindings), HttpResponse> {
    let mut guard = state
        .lock()
        .map_err(|_| HttpResponse::error_json(500, "internal state lock error"))?;
    let claims = require_auth(&guard, req, now_s)?;
    let seq = guard.next_task_seq;
    guard.next_task_seq += 1;
    let bindings = WorkerProfileBindings::from_profile(guard.router.profile());
    Ok((claims, seq, bindings))
}

fn record_local_egress(state: &Arc<Mutex<AppState>>) {
    if let Ok(mut guard) = state.lock() {
        guard.egress.record_local_allowed();
    }
}

fn handle_run_worker_unlocked(
    state: &Arc<Mutex<AppState>>,
    req: &HttpRequest,
    now_s: u64,
    now_ms: u64,
) -> HttpResponse {
    let (claims, seq, bindings) = match lock_auth_and_context(state, req, now_s) {
        Ok(v) => v,
        Err(resp) => return resp,
    };

    if claims.role == Role::Reviewer {
        return HttpResponse::error_json(403, "reviewer role cannot dispatch workers");
    }

    let worker = match extract_json_string(&req.body, "worker") {
        Some(w) if is_valid_worker_name(w.trim()) => w.trim().to_string(),
        _ => {
            return HttpResponse::error_json(
                400,
                "invalid or missing 'worker'; expected ocr, rag, deliverables, or sandbox",
            )
        }
    };

    let action = match extract_json_string(&req.body, "action") {
        Some(a) if !a.trim().is_empty() => a.trim().to_string(),
        _ => return HttpResponse::error_json(400, "missing or empty 'action'"),
    };

    let trace_id = extract_json_string(&req.body, "trace_id")
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("tr-worker-{seq}"));
    let task_id = extract_json_string(&req.body, "task_id")
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("task-worker-{seq}"));
    let raw_args_json =
        extract_json_object_raw(&req.body, "args").unwrap_or_else(|| "{}".to_string());
    // Inject server JWT user_role for ALL workers, plus hardware profile bindings for ocr/rag.
    let args_json = inject_worker_args(&worker, &raw_args_json, claims.role, &bindings);

    let tool_name = policy_tool_for_worker(&worker, &action);
    let mode = if worker == "sandbox" {
        PermissionMode::SandboxAuto
    } else {
        PermissionMode::RequestReview
    };
    let tool_req = ToolRequest::new(tool_name, &action);
    let outcome = lc_policy::evaluate(claims.role, mode, &tool_req);
    match outcome.decision {
        Decision::Deny => return HttpResponse::error_json(403, outcome.reason),
        Decision::Ask => {
            if !approval_confirmed(&req.body) {
                return approval_required_response(tool_name, outcome.rule_id, outcome.reason);
            }
        }
        Decision::Allow => {}
    }

    let rpc_request = format!(
        "{{\"trace_id\":\"{}\",\"task_id\":\"{}\",\"worker\":\"{}\",\"action\":\"{}\",\"args\":{args_json}}}",
        escape_json(&trace_id),
        escape_json(&task_id),
        escape_json(&worker),
        escape_json(&action)
    );

    let (exit_ok, stdout_trimmed) = match spawn_python_worker_command(&rpc_request) {
        Ok(res) => res,
        Err(e) => {
            record_local_egress(state);
            let status = if e.contains("timed out") {
                504
            } else if e.contains("cancelled") {
                409
            } else {
                502
            };
            return HttpResponse::error_json(status, &e);
        }
    };

    let is_json_obj = stdout_trimmed.starts_with('{') && stdout_trimmed.ends_with('}');
    let worker_status = if is_json_obj {
        extract_json_string(&stdout_trimmed, "status")
    } else {
        None
    };

    let telemetry = if worker == "ocr" && is_json_obj {
        format_ocr_telemetry_fields(&stdout_trimmed)
    } else {
        String::new()
    };

    let ctx = TraceContext::new(&trace_id, &task_id);
    let audit_status = worker_status.as_deref().unwrap_or("invalid_response");
    let audit_payload = format!(
        "{{\"actor\":\"{}\",\"role\":\"{}\",\"worker\":\"{}\",\"action\":\"{}\",\"status\":\"{}\",\"policy_rule\":\"{}\"{telemetry}}}",
        escape_json(&claims.sub),
        role_to_str(claims.role),
        escape_json(&worker),
        escape_json(&action),
        escape_json(audit_status),
        escape_json(outcome.rule_id)
    );
    if let Ok(mut guard) = state.lock() {
        guard.egress.record_local_allowed();
        guard.append_audit(&ctx, now_ms, "worker_dispatched", audit_payload);
    }

    match worker_status.as_deref() {
        Some("ok") if exit_ok => HttpResponse::json(200, stdout_trimmed),
        Some("error") => HttpResponse::json(400, stdout_trimmed),
        _ => HttpResponse::error_json(502, "python worker returned invalid RPC response"),
    }
}

fn format_stream_event(
    trace_id: &str,
    task_id: &str,
    timestamp: &str,
    event: &str,
    payload_json: &str,
) -> String {
    format!(
        "{{\"trace_id\":\"{}\",\"task_id\":\"{}\",\"timestamp\":\"{}\",\"event\":\"{}\",\"payload\":{payload_json}}}",
        escape_json(trace_id),
        escape_json(task_id),
        escape_json(timestamp),
        escape_json(event)
    )
}

fn format_egress_event(state: &AppState, trace_id: &str, task_id: &str, timestamp: &str) -> String {
    format_stream_event(
        trace_id,
        task_id,
        timestamp,
        "egress_snapshot",
        &format!(
            "{{\"external_calls\":{},\"allowed_local_calls\":{},\"blocked_attempts\":{}}}",
            state.egress.external_calls(),
            state.egress.allowed_local_calls(),
            state.egress.blocked_attempts()
        ),
    )
}

pub(crate) fn current_unix_s() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

pub(crate) fn current_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Formats a Unix epoch timestamp (seconds) as RFC 3339 / ISO-8601 UTC (`YYYY-MM-DDTHH:MM:SSZ`).
pub fn format_iso8601_utc(unix_s: u64) -> String {
    let days = (unix_s / 86_400) as i64;
    let secs_of_day = unix_s % 86_400;
    let hour = secs_of_day / 3_600;
    let min = (secs_of_day % 3_600) / 60;
    let sec = secs_of_day % 60;

    // Howard Hinnant's civil-from-days algorithm.
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if month <= 2 { 1 } else { 0 };

    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{min:02}:{sec:02}Z")
}

fn artifacts_root_dir() -> PathBuf {
    if std::path::Path::new("config/profiles").exists() {
        PathBuf::from("artifacts")
    } else {
        PathBuf::from("../artifacts")
    }
}

pub(crate) fn query_param(query: &str, key: &str) -> Option<String> {
    for pair in query.split('&') {
        let Some((k, v)) = pair.split_once('=') else {
            continue;
        };
        if k == key {
            return Some(url_decode(v));
        }
    }
    None
}

fn url_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(b) = u8::from_str_radix(hex, 16) {
                    out.push(b);
                    i += 3;
                    continue;
                }
            }
        } else if bytes[i] == b'+' {
            out.push(b' ');
            i += 1;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

fn collect_artifacts(dir: &std::path::Path, root: &std::path::Path, out: &mut Vec<String>) {
    let entries = match std::fs::read_dir(dir) {
        Ok(e) => e,
        Err(_) => return,
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_artifacts(&path, root, out);
        } else if path.is_file() {
            let rel = match path.strip_prefix(root) {
                Ok(r) => r.to_string_lossy().replace('\\', "/"),
                Err(_) => continue,
            };
            let name = path
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_else(|| rel.clone());
            let bytes = std::fs::read(&path).unwrap_or_default();
            let sha = sha256_hex(&bytes);
            out.push(format!(
                "{{\"path\":\"{}\",\"name\":\"{}\",\"size_bytes\":{},\"sha256\":\"{}\"}}",
                escape_json(&rel),
                escape_json(&name),
                bytes.len(),
                sha
            ));
        }
    }
}

fn artifact_content_type(name: &str) -> &'static str {
    let lower = name.to_lowercase();
    if lower.ends_with(".html") || lower.ends_with(".htm") {
        "text/html; charset=utf-8"
    } else if lower.ends_with(".docx") {
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    } else if lower.ends_with(".xlsx") {
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    } else if lower.ends_with(".pptx") {
        "application/vnd.openxmlformats-officedocument.presentationml.presentation"
    } else if lower.ends_with(".json") || lower.ends_with(".jsonl") {
        "application/json"
    } else if lower.ends_with(".md") || lower.ends_with(".txt") {
        "text/plain; charset=utf-8"
    } else {
        "application/octet-stream"
    }
}

fn handle_list_conversations(state: &AppState, req: &HttpRequest, now_s: u64) -> HttpResponse {
    if let Err(resp) = require_auth(state, req, now_s) {
        return resp;
    }
    let budget = state.default_budget_tokens;
    let mut rows: Vec<(u64, String)> = state
        .conversations
        .iter()
        .map(|(id, msgs)| {
            let approx_tokens = estimate_messages_tokens(msgs);
            let utilization_pct = compute_utilization_pct(approx_tokens, budget);
            let meta = state.conversation_meta.get(id);
            let title = meta
                .map(|m| m.title.clone())
                .unwrap_or_else(|| derive_title(msgs));
            let tier = meta
                .map(|m| m.compaction_tier.as_str())
                .unwrap_or("none");
            let updated = meta.map(|m| m.updated_at_ms).unwrap_or(0);
            let created = meta.map(|m| m.created_at_ms).unwrap_or(updated);
            let json = format!(
                "{{\"id\":\"{}\",\"title\":\"{}\",\"message_count\":{},\"approx_tokens\":{approx_tokens},\"budget_tokens\":{budget},\"utilization_pct\":{utilization_pct},\"compaction_tier\":\"{}\",\"updated_at_ms\":{updated},\"created_at_ms\":{created}}}",
                escape_json(id),
                escape_json(&title),
                msgs.len(),
                escape_json(tier)
            );
            (updated, json)
        })
        .collect();
    rows.sort_by(|a, b| b.0.cmp(&a.0));
    let items: Vec<String> = rows.into_iter().map(|(_, j)| j).collect();
    HttpResponse::json(200, format!("{{\"conversations\":[{}]}}", items.join(",")))
}

fn handle_get_conversation(
    state: &AppState,
    req: &HttpRequest,
    raw_id: &str,
    now_s: u64,
) -> HttpResponse {
    if let Err(resp) = require_auth(state, req, now_s) {
        return resp;
    }
    let id = match sanitize_id(raw_id) {
        Ok(s) => s,
        Err(e) => return HttpResponse::error_json(400, &e.to_string()),
    };
    let msgs = match state.conversations.get(&id) {
        Some(m) => m,
        None => return HttpResponse::error_json(404, "conversation not found"),
    };
    let budget = state.default_budget_tokens;
    let approx_tokens = estimate_messages_tokens(msgs);
    let utilization_pct = compute_utilization_pct(approx_tokens, budget);
    let meta = state.conversation_meta.get(&id);
    let title = meta
        .map(|m| m.title.clone())
        .unwrap_or_else(|| derive_title(msgs));
    let summary = meta.map(|m| m.summary.as_str()).unwrap_or("");
    let tier = meta.map(|m| m.compaction_tier.as_str()).unwrap_or("none");
    let updated = meta.map(|m| m.updated_at_ms).unwrap_or(0);
    let created = meta.map(|m| m.created_at_ms).unwrap_or(updated);
    let msgs_json: Vec<String> = msgs
        .iter()
        .map(|m| {
            format!(
                "{{\"role\":\"{}\",\"content\":\"{}\"}}",
                escape_json(&m.role),
                escape_json(&m.content)
            )
        })
        .collect();
    HttpResponse::json(
        200,
        format!(
            "{{\"id\":\"{}\",\"title\":\"{}\",\"summary\":\"{}\",\"messages\":[{}],\"approx_tokens\":{approx_tokens},\"budget_tokens\":{budget},\"utilization_pct\":{utilization_pct},\"compaction_tier\":\"{}\",\"updated_at_ms\":{updated},\"created_at_ms\":{created}}}",
            escape_json(&id),
            escape_json(&title),
            escape_json(summary),
            msgs_json.join(","),
            escape_json(tier)
        ),
    )
}

fn handle_rename_conversation(
    state: &mut AppState,
    req: &HttpRequest,
    raw_id: &str,
    now_s: u64,
    now_ms: u64,
) -> HttpResponse {
    let claims = match require_auth(state, req, now_s) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if claims.role == Role::Reviewer {
        return HttpResponse::error_json(403, "reviewer role cannot rename conversations");
    }
    let id = match sanitize_id(raw_id) {
        Ok(s) => s,
        Err(e) => return HttpResponse::error_json(400, &e.to_string()),
    };
    let title = match extract_json_string(&req.body, "title") {
        Some(t) if !t.trim().is_empty() => t,
        _ => return HttpResponse::error_json(400, "missing or empty 'title'"),
    };
    match state.rename_conversation(&id, &title, now_ms) {
        Ok(Some(meta)) => HttpResponse::json(
            200,
            format!(
                "{{\"id\":\"{}\",\"title\":\"{}\"}}",
                escape_json(&meta.id),
                escape_json(&meta.title)
            ),
        ),
        Ok(None) => HttpResponse::error_json(404, "conversation not found"),
        Err(e) => HttpResponse::error_json(400, &e.to_string()),
    }
}

fn handle_compact_conversation(
    state: &mut AppState,
    req: &HttpRequest,
    raw_id: &str,
    now_s: u64,
    now_ms: u64,
) -> HttpResponse {
    let claims = match require_auth(state, req, now_s) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if claims.role == Role::Reviewer {
        return HttpResponse::error_json(403, "reviewer role cannot compact conversations");
    }
    let id = match sanitize_id(raw_id) {
        Ok(s) => s,
        Err(e) => return HttpResponse::error_json(400, &e.to_string()),
    };
    if !state.conversations.contains_key(&id) {
        return HttpResponse::error_json(404, "conversation not found");
    }
    match state.compact_conversation_by_id(&id, 6, now_ms) {
        Ok((stored, rep)) => HttpResponse::json(
            200,
            format!(
                "{{\"id\":\"{}\",\"tier\":\"{}\",\"tokens_before\":{},\"tokens_after\":{},\"budget_tokens\":{},\"utilization_pct\":{},\"compacted\":{},\"summary_required\":{},\"messages_before\":{},\"messages_after\":{},\"summary\":\"{}\"}}",
                escape_json(&stored.meta.id),
                escape_json(&rep.tier),
                rep.tokens_before,
                rep.tokens_after,
                rep.budget_tokens,
                rep.utilization_pct,
                rep.compacted,
                rep.summary_required,
                rep.messages_before,
                rep.messages_after,
                escape_json(&stored.meta.summary)
            ),
        ),
        Err(e) => HttpResponse::error_json(500, &e.to_string()),
    }
}

fn handle_delete_conversation(
    state: &mut AppState,
    req: &HttpRequest,
    raw_id: &str,
    now_s: u64,
) -> HttpResponse {
    let claims = match require_auth(state, req, now_s) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if claims.role == Role::Reviewer {
        return HttpResponse::error_json(403, "reviewer role cannot delete conversations");
    }
    let id = match sanitize_id(raw_id) {
        Ok(s) => s,
        Err(e) => return HttpResponse::error_json(400, &e.to_string()),
    };
    match state.delete_conversation_by_id(&id) {
        Ok(deleted) => HttpResponse::json(
            200,
            format!("{{\"id\":\"{}\",\"deleted\":{deleted}}}", escape_json(&id)),
        ),
        Err(e) => HttpResponse::error_json(500, &e.to_string()),
    }
}

fn handle_list_memory_facts(state: &AppState, req: &HttpRequest, now_s: u64) -> HttpResponse {
    if let Err(resp) = require_auth(state, req, now_s) {
        return resp;
    }
    let items: Vec<String> = state
        .memory_facts
        .iter()
        .map(|f| {
            format!(
                "{{\"id\":\"{}\",\"content\":\"{}\",\"category\":\"{}\",\"created_at_ms\":{}}}",
                escape_json(&f.id),
                escape_json(&f.content),
                escape_json(&f.category),
                f.created_at_ms
            )
        })
        .collect();
    HttpResponse::json(200, format!("{{\"facts\":[{}]}}", items.join(",")))
}

fn handle_add_memory_fact(
    state: &mut AppState,
    req: &HttpRequest,
    now_s: u64,
    now_ms: u64,
) -> HttpResponse {
    let claims = match require_auth(state, req, now_s) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if claims.role == Role::Reviewer {
        return HttpResponse::error_json(403, "reviewer role cannot add memory facts");
    }
    let content = match extract_json_string(&req.body, "content") {
        Some(c) if !c.trim().is_empty() => c,
        _ => return HttpResponse::error_json(400, "missing or empty 'content'"),
    };
    let category = extract_json_string(&req.body, "category");
    match state.add_memory_fact(&content, category.as_deref(), now_ms) {
        Ok(f) => HttpResponse::json(
            201,
            format!(
                "{{\"id\":\"{}\",\"content\":\"{}\",\"category\":\"{}\",\"created_at_ms\":{}}}",
                escape_json(&f.id),
                escape_json(&f.content),
                escape_json(&f.category),
                f.created_at_ms
            ),
        ),
        Err(e) => HttpResponse::error_json(400, &e.to_string()),
    }
}

fn handle_delete_memory_fact(
    state: &mut AppState,
    req: &HttpRequest,
    raw_id: &str,
    now_s: u64,
) -> HttpResponse {
    let claims = match require_auth(state, req, now_s) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if claims.role == Role::Reviewer {
        return HttpResponse::error_json(403, "reviewer role cannot delete memory facts");
    }
    let id = match sanitize_id(raw_id) {
        Ok(s) => s,
        Err(e) => return HttpResponse::error_json(400, &e.to_string()),
    };
    match state.delete_memory_fact(&id) {
        Ok(deleted) => HttpResponse::json(
            200,
            format!("{{\"id\":\"{}\",\"deleted\":{deleted}}}", escape_json(&id)),
        ),
        Err(e) => HttpResponse::error_json(500, &e.to_string()),
    }
}

fn handle_memory_stats(state: &AppState, req: &HttpRequest, now_s: u64) -> HttpResponse {
    if let Err(resp) = require_auth(state, req, now_s) {
        return resp;
    }
    let conversation_count = state.conversations.len();
    let message_count: usize = state.conversations.values().map(|m| m.len()).sum();
    let total_tokens: usize = state
        .conversations
        .values()
        .fold(0usize, |acc, m| acc.saturating_add(estimate_messages_tokens(m)));
    let fact_count = state.memory_facts.len();
    let disk_bytes = state.memory_store.disk_bytes();
    let budget_tokens = state.default_budget_tokens;
    HttpResponse::json(
        200,
        format!(
            "{{\"conversation_count\":{conversation_count},\"message_count\":{message_count},\"total_tokens\":{total_tokens},\"fact_count\":{fact_count},\"disk_bytes\":{disk_bytes},\"budget_tokens\":{budget_tokens}}}"
        ),
    )
}

fn validate_kb_path_id(raw: &str, label: &str) -> Result<String, HttpResponse> {
    let decoded = url_decode(raw);
    let trimmed = decoded.trim();
    if trimmed.is_empty()
        || decoded.contains("..")
        || decoded.contains('/')
        || decoded.contains('\\')
        || decoded.contains('\0')
    {
        return Err(HttpResponse::error_json(400, &format!("invalid {label}")));
    }
    Ok(trimmed.to_string())
}

fn handle_kb_list_documents_unlocked(
    state: &Arc<Mutex<AppState>>,
    req: &HttpRequest,
    now_s: u64,
) -> HttpResponse {
    let (claims, seq, bindings) = match lock_auth_and_context(state, req, now_s) {
        Ok(v) => v,
        Err(resp) => return resp,
    };

    let mut parts = Vec::new();
    for key in ["department", "classification", "search"] {
        if let Some(val) = query_param(&req.query, key)
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
        {
            parts.push(format!("\"{key}\":\"{}\"", escape_json(&val)));
        }
    }
    if let Some(limit) = query_param(&req.query, "limit").and_then(|s| s.trim().parse::<u64>().ok())
    {
        parts.push(format!("\"limit\":{}", limit.clamp(1, 1000)));
    }
    if let Some(offset) =
        query_param(&req.query, "offset").and_then(|s| s.trim().parse::<u64>().ok())
    {
        parts.push(format!("\"offset\":{offset}"));
    }

    let raw_args = format!("{{{}}}", parts.join(","));
    let args = inject_worker_args("rag", &raw_args, claims.role, &bindings);
    let (trace_id, task_id) = (format!("tr-kb-{seq}"), format!("task-kb-{seq}"));
    let (ok, result_json, _artifact) =
        run_python_worker(&trace_id, &task_id, "rag", "list_docs", &args);
    record_local_egress(state);
    if ok {
        HttpResponse::json(200, result_json)
    } else {
        HttpResponse::json(500, result_json)
    }
}

fn handle_kb_get_chunk_unlocked(
    state: &Arc<Mutex<AppState>>,
    req: &HttpRequest,
    raw_id: &str,
    raw_chunk_id: &str,
    now_s: u64,
) -> HttpResponse {
    let (claims, seq, bindings) = match lock_auth_and_context(state, req, now_s) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let doc_id = match validate_kb_path_id(raw_id, "document id") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let chunk_id = match validate_kb_path_id(raw_chunk_id, "chunk id") {
        Ok(id) => id,
        Err(resp) => return resp,
    };

    let raw_args = format!(
        "{{\"document_id\":\"{}\",\"chunk_id\":\"{}\"}}",
        escape_json(&doc_id),
        escape_json(&chunk_id)
    );
    let args = inject_worker_args("rag", &raw_args, claims.role, &bindings);
    let (trace_id, task_id) = (format!("tr-kb-{seq}"), format!("task-kb-{seq}"));
    let (ok, result_json, _artifact) =
        run_python_worker(&trace_id, &task_id, "rag", "get_chunk", &args);
    record_local_egress(state);
    if !ok {
        return HttpResponse::json(500, result_json);
    }

    let chunk_obj = extract_json_object_raw(&result_json, "chunk");
    let found = extract_json_bool(&result_json, "found") == Some(true);
    if let Some(chunk) = chunk_obj {
        HttpResponse::json(200, chunk)
    } else if found {
        HttpResponse::json(200, result_json)
    } else {
        HttpResponse::error_json(404, "chunk not found")
    }
}

fn handle_kb_clear_unlocked(
    state: &Arc<Mutex<AppState>>,
    req: &HttpRequest,
    now_s: u64,
    now_ms: u64,
) -> HttpResponse {
    let (claims, seq, bindings) = match lock_auth_and_context(state, req, now_s) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    if claims.role != Role::Admin {
        return HttpResponse::error_json(
            403,
            "admin role required to clear the entire knowledge base",
        );
    }

    let outcome = lc_policy::evaluate(
        claims.role,
        PermissionMode::RequestReview,
        &ToolRequest::new("kb.clear", "clear_kb"),
    );
    if outcome.decision == Decision::Deny {
        return HttpResponse::error_json(403, outcome.reason);
    }

    let include_jobs = query_param(&req.query, "include_jobs")
        .map(|v| !matches!(v.to_ascii_lowercase().as_str(), "0" | "false" | "no"))
        .unwrap_or(true);
    let raw_args = format!("{{\"include_jobs\":{include_jobs}}}");
    let args = inject_worker_args("rag", &raw_args, claims.role, &bindings);
    let (trace_id, task_id) = (format!("tr-kb-{seq}"), format!("task-kb-{seq}"));
    let (ok, result_json, _artifact) =
        run_python_worker(&trace_id, &task_id, "rag", "clear_kb", &args);

    let ctx = TraceContext::new(&trace_id, &task_id);
    let audit_status = if ok { "OK" } else { "ERROR" };
    if let Ok(mut guard) = state.lock() {
        guard.egress.record_local_allowed();
        guard.append_audit(
            &ctx,
            now_ms,
            "kb_cleared",
            format!(
                "{{\"actor\":\"{}\",\"role\":\"{}\",\"include_jobs\":{include_jobs},\"status\":\"{audit_status}\"}}",
                escape_json(&claims.sub),
                role_to_str(claims.role)
            ),
        );
    }

    if ok {
        HttpResponse::json(200, result_json)
    } else {
        HttpResponse::json(500, result_json)
    }
}

fn handle_kb_delete_document_unlocked(
    state: &Arc<Mutex<AppState>>,
    req: &HttpRequest,
    raw_id: &str,
    now_s: u64,
    now_ms: u64,
) -> HttpResponse {
    let (claims, seq, bindings) = match lock_auth_and_context(state, req, now_s) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    if claims.role == Role::Reviewer {
        return HttpResponse::error_json(403, "reviewer role cannot delete KB documents");
    }
    let doc_id = match validate_kb_path_id(raw_id, "document id") {
        Ok(id) => id,
        Err(resp) => return resp,
    };

    let outcome = lc_policy::evaluate(
        claims.role,
        PermissionMode::RequestReview,
        &ToolRequest::new("kb.delete", "delete_doc"),
    );
    if outcome.decision == Decision::Deny {
        return HttpResponse::error_json(403, outcome.reason);
    }

    let raw_args = format!("{{\"document_id\":\"{}\"}}", escape_json(&doc_id));
    let args = inject_worker_args("rag", &raw_args, claims.role, &bindings);
    let (trace_id, task_id) = (format!("tr-kb-{seq}"), format!("task-kb-{seq}"));
    let (ok, result_json, _artifact) =
        run_python_worker(&trace_id, &task_id, "rag", "delete_doc", &args);
    let deleted = ok && extract_json_bool(&result_json, "deleted").unwrap_or(false);

    let ctx = TraceContext::new(&trace_id, &task_id);
    let audit_status = if ok { "OK" } else { "ERROR" };
    if let Ok(mut guard) = state.lock() {
        guard.egress.record_local_allowed();
        guard.append_audit(
            &ctx,
            now_ms,
            "kb_document_deleted",
            format!(
                "{{\"actor\":\"{}\",\"role\":\"{}\",\"document_id\":\"{}\",\"deleted\":{deleted},\"status\":\"{audit_status}\"}}",
                escape_json(&claims.sub),
                role_to_str(claims.role),
                escape_json(&doc_id)
            ),
        );
    }

    if ok {
        HttpResponse::json(
            200,
            format!(
                "{{\"document_id\":\"{}\",\"deleted\":{deleted}}}",
                escape_json(&doc_id)
            ),
        )
    } else {
        HttpResponse::json(500, result_json)
    }
}

/// Handles `POST /api/kb/pick-folder` without holding `AppState` while the OS
/// folder dialog is open, and without modifying the active workspace root.
fn handle_kb_pick_folder_unlocked(
    state: &Arc<Mutex<AppState>>,
    req: &HttpRequest,
    now_s: u64,
) -> HttpResponse {
    let claims = {
        let guard = match state.lock() {
            Ok(g) => g,
            Err(_) => return HttpResponse::error_json(500, "internal state lock error"),
        };
        match require_auth(&guard, req, now_s) {
            Ok(c) => c,
            Err(resp) => return resp,
        }
    };
    if claims.role == Role::Reviewer {
        return HttpResponse::error_json(403, "reviewer role cannot ingest KB folders");
    }

    match crate::workspace::pick_folder_native_with_prompt("Select Folder to Ingest") {
        Err(e) => HttpResponse::error_json(500, &e.to_string()),
        Ok(None) => HttpResponse::json(200, "{\"cancelled\":true,\"path\":null}"),
        Ok(Some(raw_path)) => {
            let trimmed = raw_path.trim();
            if trimmed.is_empty() {
                return HttpResponse::json(200, "{\"cancelled\":true,\"path\":null}");
            }
            let canonical = match std::fs::canonicalize(trimmed) {
                Ok(p) if p.is_dir() => p,
                Ok(_) => return HttpResponse::error_json(400, "selected path is not a directory"),
                Err(e) => {
                    return HttpResponse::error_json(400, &format!("invalid folder path: {e}"))
                }
            };
            let path_str = canonical.to_string_lossy().to_string();
            HttpResponse::json(
                200,
                format!(
                    "{{\"cancelled\":false,\"path\":\"{}\"}}",
                    escape_json(&path_str)
                ),
            )
        }
    }
}

fn handle_kb_ingest_folder_unlocked(
    state: &Arc<Mutex<AppState>>,
    req: &HttpRequest,
    now_s: u64,
    now_ms: u64,
) -> HttpResponse {
    let (claims, seq, bindings) = match lock_auth_and_context(state, req, now_s) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    if claims.role == Role::Reviewer {
        return HttpResponse::error_json(403, "reviewer role cannot ingest KB folders");
    }

    let outcome = lc_policy::evaluate(
        claims.role,
        PermissionMode::RequestReview,
        &ToolRequest::new("kb.write", "ingest_folder"),
    );
    match outcome.decision {
        Decision::Deny => return HttpResponse::error_json(403, outcome.reason),
        Decision::Ask => {
            if !approval_confirmed(&req.body) {
                return approval_required_response("kb.write", outcome.rule_id, outcome.reason);
            }
        }
        Decision::Allow => {}
    }

    let folder_path = match extract_json_string(&req.body, "folder_path") {
        Some(p) if !p.trim().is_empty() => {
            let trimmed = p.trim();
            trimmed
                .strip_prefix(r"\\?\")
                .unwrap_or(trimmed)
                .to_string()
        }
        _ => return HttpResponse::error_json(400, "missing or empty 'folder_path'"),
    };
    let recursive = extract_json_bool(&req.body, "recursive").unwrap_or(true);
    let embed = extract_json_bool(&req.body, "embed").unwrap_or(true);
    let ocr_fallback = extract_json_bool(&req.body, "ocr_fallback").unwrap_or(true);

    let mut parts = vec![format!("\"folder_path\":\"{}\"", escape_json(&folder_path))];
    for key in ["department", "classification", "doc_type"] {
        if let Some(val) = extract_json_string(&req.body, key)
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
        {
            parts.push(format!("\"{key}\":\"{}\"", escape_json(&val)));
        }
    }
    let allowed_roles = extract_json_string_array(&req.body, "allowed_roles");
    if !allowed_roles.is_empty() {
        let joined = allowed_roles
            .iter()
            .map(|r| format!("\"{}\"", escape_json(r)))
            .collect::<Vec<_>>()
            .join(",");
        parts.push(format!("\"allowed_roles\":[{joined}]"));
    }
    parts.push(format!("\"recursive\":{recursive}"));
    parts.push(format!("\"embed\":{embed}"));
    parts.push(format!("\"ocr_fallback\":{ocr_fallback}"));
    if let Some(max_files) = extract_json_u64(&req.body, "max_files") {
        parts.push(format!("\"max_files\":{}", max_files.clamp(1, 5000)));
    }

    let raw_args = format!("{{{}}}", parts.join(","));
    let args = inject_worker_args("rag", &raw_args, claims.role, &bindings);
    let (trace_id, task_id) = (format!("tr-kb-{seq}"), format!("task-kb-{seq}"));
    let job_id = format!("kb-job-{seq}-{now_ms}");
    let dept = extract_json_string(&req.body, "department")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "general".to_string());
    let cls = extract_json_string(&req.body, "classification")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "internal".to_string());
    let ingest_secs = std::env::var("LC_INGEST_MAX_RUNTIME_S")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .map(|v| v.clamp(60, 7200))
        .unwrap_or(3600);
    let rpc_req = format!(
        "{{\"trace_id\":\"{}\",\"task_id\":\"{}\",\"worker\":\"rag\",\"action\":\"ingest_folder\",\"args\":{}}}",
        escape_json(&trace_id),
        escape_json(&task_id),
        args
    );

    let cancel_flag = match state.lock() {
        Ok(mut guard) => {
            let flag = guard.register_cancel_flag(&job_id);
            let ctx = TraceContext::new(&trace_id, &task_id);
            guard.append_audit(
                &ctx,
                now_ms,
                "kb_ingest_folder_queued",
                format!(
                    "{{\"actor\":\"{}\",\"role\":\"{}\",\"job_id\":\"{}\",\"folder_path\":\"{}\",\"policy_rule\":\"{}\"}}",
                    escape_json(&claims.sub),
                    role_to_str(claims.role),
                    escape_json(&job_id),
                    escape_json(&folder_path),
                    escape_json(outcome.rule_id)
                ),
            );
            flag
        }
        Err(_) => return HttpResponse::error_json(500, "failed to acquire daemon state lock"),
    };

    let state_bg = Arc::clone(state);
    let job_id_bg = job_id.clone();
    let trace_id_bg = trace_id.clone();
    let task_id_bg = task_id.clone();
    let actor_bg = claims.sub.clone();
    let role_str_bg = role_to_str(claims.role).to_string();
    let folder_bg = folder_path.clone();
    let rule_bg = outcome.rule_id.to_string();
    std::thread::spawn(move || {
        let (ok, _body) = match spawn_python_worker_command_with_options(
            &rpc_req,
            Duration::from_secs(ingest_secs),
            MAX_WORKER_STDOUT_BYTES,
            Some(&cancel_flag),
        ) {
            Ok((ok, body)) => (ok, body),
            Err(err) => (false, format!("{{\"error\":\"{}\"}}", escape_json(&err))),
        };
        let done_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(now_ms);
        let ctx = TraceContext::new(&trace_id_bg, &task_id_bg);
        let audit_status = if ok { "OK" } else { "ERROR" };
        if let Ok(mut guard) = state_bg.lock() {
            guard.remove_cancel_flag(&job_id_bg);
            guard.egress.record_local_allowed();
            guard.append_audit(
                &ctx,
                done_ms,
                "kb_ingest_folder",
                format!(
                    "{{\"actor\":\"{}\",\"role\":\"{}\",\"job_id\":\"{}\",\"folder_path\":\"{}\",\"status\":\"{audit_status}\",\"policy_rule\":\"{}\"}}",
                    escape_json(&actor_bg),
                    escape_json(&role_str_bg),
                    escape_json(&job_id_bg),
                    escape_json(&folder_bg),
                    escape_json(&rule_bg)
                ),
            );
        }
    });

    HttpResponse::json(
        202,
        format!(
            "{{\"job_id\":\"{}\",\"status\":\"queued\",\"source_path\":\"{}\",\"total_files\":0,\"processed_files\":0,\"indexed_files\":0,\"skipped_files\":0,\"failed_files\":0,\"errors\":[],\"department\":\"{}\",\"classification\":\"{}\",\"created_at\":{now_s},\"updated_at\":{now_s}}}",
            escape_json(&job_id),
            escape_json(&folder_path),
            escape_json(&dept),
            escape_json(&cls),
        ),
    )
}

fn fetch_ollama_loopback_get(path: &str) -> Result<String, String> {
    use std::io::Write as _;
    use std::net::ToSocketAddrs as _;
    let base = std::env::var("LC_OLLAMA_BASE_URL")
        .ok()
        .map(|s| s.trim().trim_end_matches('/').to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "http://127.0.0.1:11434".to_string());
    let host_port = base
        .strip_prefix("http://")
        .or_else(|| base.strip_prefix("https://"))
        .unwrap_or("127.0.0.1:11434");
    let addr = host_port
        .to_socket_addrs()
        .map_err(|e| format!("invalid ollama addr: {e}"))?
        .next()
        .ok_or_else(|| "no loopback address resolved".to_string())?;
    let mut stream = std::net::TcpStream::connect_timeout(&addr, Duration::from_secs(2))
        .map_err(|e| format!("ollama unreachable: {e}"))?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
    let req = format!("GET {path} HTTP/1.1\r\nHost: {host_port}\r\nConnection: close\r\n\r\n");
    stream
        .write_all(req.as_bytes())
        .map_err(|e| format!("write failed: {e}"))?;
    let mut raw = Vec::new();
    stream
        .take(2 * 1024 * 1024)
        .read_to_end(&mut raw)
        .map_err(|e| format!("read failed: {e}"))?;
    let text = String::from_utf8_lossy(&raw);
    let body = text
        .split_once("\r\n\r\n")
        .map(|(_, b)| b)
        .unwrap_or("")
        .trim();
    if body.is_empty() {
        return Err("empty ollama response".to_string());
    }
    Ok(body.to_string())
}

fn handle_models_installed_unlocked() -> HttpResponse {
    let tags_res = fetch_ollama_loopback_get("/api/tags");
    let ps_res = fetch_ollama_loopback_get("/api/ps");
    let reachable = tags_res.is_ok() || ps_res.is_ok();
    let tags_arr = tags_res
        .ok()
        .and_then(|s| extract_json_array_raw(&s, "models"))
        .unwrap_or_else(|| "[]".to_string());
    let ps_arr = ps_res
        .ok()
        .and_then(|s| extract_json_array_raw(&s, "models"))
        .unwrap_or_else(|| "[]".to_string());
    HttpResponse::json(
        200,
        format!(
            "{{\"ollama_reachable\":{reachable},\"installed\":{tags_arr},\"running\":{ps_arr}}}"
        ),
    )
}

fn handle_kb_list_jobs_unlocked(
    state: &Arc<Mutex<AppState>>,
    req: &HttpRequest,
    now_s: u64,
) -> HttpResponse {
    let (claims, seq, bindings) = match lock_auth_and_context(state, req, now_s) {
        Ok(v) => v,
        Err(resp) => return resp,
    };

    let mut parts = Vec::new();
    if let Some(limit) = query_param(&req.query, "limit").and_then(|s| s.trim().parse::<u64>().ok())
    {
        parts.push(format!("\"limit\":{}", limit.clamp(1, 500)));
    }

    let raw_args = format!("{{{}}}", parts.join(","));
    let args = inject_worker_args("rag", &raw_args, claims.role, &bindings);
    let (trace_id, task_id) = (format!("tr-kb-{seq}"), format!("task-kb-{seq}"));
    let (ok, result_json, _artifact) =
        run_python_worker(&trace_id, &task_id, "rag", "list_jobs", &args);
    record_local_egress(state);
    if ok {
        HttpResponse::json(200, result_json)
    } else {
        HttpResponse::json(500, result_json)
    }
}

fn handle_kb_stats_unlocked(
    state: &Arc<Mutex<AppState>>,
    req: &HttpRequest,
    now_s: u64,
) -> HttpResponse {
    let (claims, seq, bindings) = match lock_auth_and_context(state, req, now_s) {
        Ok(v) => v,
        Err(resp) => return resp,
    };

    let args = inject_worker_args("rag", "{}", claims.role, &bindings);
    let (trace_id, task_id) = (format!("tr-kb-{seq}"), format!("task-kb-{seq}"));
    let (ok, result_json, _artifact) =
        run_python_worker(&trace_id, &task_id, "rag", "stats", &args);
    record_local_egress(state);
    if ok {
        HttpResponse::json(200, result_json)
    } else {
        HttpResponse::json(500, result_json)
    }
}

fn normalize_kb_health_json(result_json: &str) -> String {
    let total_docs = extract_json_u64(result_json, "total_docs").unwrap_or(0);
    let embedded_docs = extract_json_u64(result_json, "embedded_docs").unwrap_or(0);
    let degraded_bm25_docs = extract_json_u64(result_json, "degraded_bm25_docs").unwrap_or(0);
    let embedding_models = extract_json_array_raw(result_json, "embedding_models")
        .map(|a| compact_json_single_line(&a))
        .unwrap_or_else(|| "[]".to_string());
    let embedding_dims = extract_json_array_raw(result_json, "embedding_dims")
        .map(|a| compact_json_single_line(&a))
        .unwrap_or_else(|| "[]".to_string());
    let model_drift_detected =
        extract_json_bool(result_json, "model_drift_detected").unwrap_or(false);
    format!(
        "{{\"total_docs\":{total_docs},\"embedded_docs\":{embedded_docs},\"degraded_bm25_docs\":{degraded_bm25_docs},\"embedding_models\":{embedding_models},\"embedding_dims\":{embedding_dims},\"model_drift_detected\":{model_drift_detected}}}"
    )
}

fn handle_kb_health_unlocked(
    state: &Arc<Mutex<AppState>>,
    req: &HttpRequest,
    now_s: u64,
) -> HttpResponse {
    let (claims, seq, bindings) = match lock_auth_and_context(state, req, now_s) {
        Ok(v) => v,
        Err(resp) => return resp,
    };

    let args = inject_worker_args("rag", "{}", claims.role, &bindings);
    let (trace_id, task_id) = (format!("tr-kb-{seq}"), format!("task-kb-{seq}"));
    let (ok, result_json, _artifact) =
        run_python_worker(&trace_id, &task_id, "rag", "rag_health", &args);
    record_local_egress(state);
    if ok {
        HttpResponse::json(200, normalize_kb_health_json(&result_json))
    } else {
        HttpResponse::json(500, result_json)
    }
}

/// Panic-safe guard that releases the single-active-heavy OCR slot on exit.
struct HeavySlotGuard {
    slot: Arc<AtomicBool>,
    active: bool,
}

impl Drop for HeavySlotGuard {
    fn drop(&mut self) {
        if self.active {
            self.slot.store(false, Ordering::SeqCst);
        }
    }
}

fn prune_finished_ocr_jobs(jobs: &mut std::collections::HashMap<String, OcrJobRecord>) {
    const MAX_RETAINED_JOBS: usize = 200;
    if jobs.len() <= MAX_RETAINED_JOBS {
        return;
    }
    let mut finished: Vec<(u64, String)> = jobs
        .values()
        .filter(|j| !matches!(j.status.as_str(), "queued" | "running"))
        .map(|j| (j.updated_at_ms, j.job_id.clone()))
        .collect();
    finished.sort_by_key(|(ts, _)| *ts);
    let to_drop = jobs.len().saturating_sub(MAX_RETAINED_JOBS);
    for (_, id) in finished.into_iter().take(to_drop) {
        jobs.remove(&id);
    }
}

fn handle_ocr_create_job_unlocked(
    state: &Arc<Mutex<AppState>>,
    req: &HttpRequest,
    now_s: u64,
    now_ms: u64,
) -> HttpResponse {
    // Authenticate and authorize before parsing/validating request payload.
    let (claims, bindings, is_single_heavy) = {
        let guard = match state.lock() {
            Ok(g) => g,
            Err(_) => return HttpResponse::error_json(500, "internal state lock error"),
        };
        let claims = match require_auth(&guard, req, now_s) {
            Ok(c) => c,
            Err(resp) => return resp,
        };
        if claims.role == Role::Reviewer {
            return HttpResponse::error_json(403, "reviewer role cannot submit OCR jobs");
        }
        let outcome = lc_policy::evaluate(
            claims.role,
            PermissionMode::RequestReview,
            &ToolRequest::new("pdf.ocr_page", "create_ocr_job"),
        );
        if outcome.decision == Decision::Deny {
            return HttpResponse::error_json(403, outcome.reason);
        }
        let bindings = WorkerProfileBindings::from_profile(guard.router.profile());
        let is_single_heavy = bindings.swap_policy == Some(SwapPolicy::SingleActiveHeavy);
        (claims, bindings, is_single_heavy)
    };

    let pdf_b64 = extract_json_string(&req.body, "pdf_b64").filter(|s| !s.trim().is_empty());
    let image_b64 = extract_json_string(&req.body, "image_b64").filter(|s| !s.trim().is_empty());
    if pdf_b64.is_none() && image_b64.is_none() {
        return HttpResponse::error_json(400, "missing 'pdf_b64' or 'image_b64'");
    }

    let (seq, jobs_arc, heavy_slot, cancel_flag, job_id, ocr_doc_id) = {
        let mut guard = match state.lock() {
            Ok(g) => g,
            Err(_) => return HttpResponse::error_json(500, "internal state lock error"),
        };
        if is_single_heavy
            && guard
                .ocr_heavy_in_flight
                .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                .is_err()
        {
            return HttpResponse::json(
                409,
                "{\"error\":\"heavy_model_busy\",\"swap_policy\":\"single_active_heavy\"}",
            );
        }

        let seq = guard.next_task_seq;
        guard.next_task_seq += 1;
        let job_id = format!("ocr-job-{seq}");
        let ocr_doc_id = extract_json_string(&req.body, "ocr_doc_id")
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| format!("ocr-doc-{seq}"));
        let cancel_flag = guard.register_cancel_flag(&job_id);
        let jobs_arc = Arc::clone(&guard.ocr_jobs);
        let heavy_slot = Arc::clone(&guard.ocr_heavy_in_flight);
        (seq, jobs_arc, heavy_slot, cancel_flag, job_id, ocr_doc_id)
    };

    let filename = extract_json_string(&req.body, "filename")
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| {
            if pdf_b64.is_some() {
                "document.pdf".to_string()
            } else {
                "image.png".to_string()
            }
        });
    let task = extract_json_string(&req.body, "task").unwrap_or_else(|| "text".to_string());
    let dpi = extract_json_u64(&req.body, "dpi").unwrap_or(250);
    let max_pages = extract_json_u64(&req.body, "max_pages").unwrap_or(0);

    let (action, mut parts) = if let Some(b64) = pdf_b64 {
        (
            "inspect_pdf",
            vec![
                format!("\"pdf_b64\":\"{}\"", escape_json(&b64)),
                format!("\"filename\":\"{}\"", escape_json(&filename)),
                format!("\"task\":\"{}\"", escape_json(&task)),
                format!("\"dpi\":{dpi}"),
                format!("\"max_pages\":{max_pages}"),
                format!("\"ocr_doc_id\":\"{}\"", escape_json(&ocr_doc_id)),
            ],
        )
    } else {
        let b64 = image_b64.unwrap_or_default();
        (
            "extract_document",
            vec![
                format!("\"image_b64\":\"{}\"", escape_json(&b64)),
                format!("\"filename\":\"{}\"", escape_json(&filename)),
                format!("\"task\":\"{}\"", escape_json(&task)),
                format!("\"ocr_doc_id\":\"{}\"", escape_json(&ocr_doc_id)),
            ],
        )
    };
    for key in ["department", "classification"] {
        if let Some(val) = extract_json_string(&req.body, key)
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
        {
            parts.push(format!("\"{key}\":\"{}\"", escape_json(&val)));
        }
    }
    let allowed_roles = extract_json_string_array(&req.body, "allowed_roles");
    if !allowed_roles.is_empty() {
        let joined = allowed_roles
            .iter()
            .map(|r| format!("\"{}\"", escape_json(r)))
            .collect::<Vec<_>>()
            .join(",");
        parts.push(format!("\"allowed_roles\":[{joined}]"));
    }

    let raw_args = format!("{{{}}}", parts.join(","));
    let args_json = inject_worker_args("ocr", &raw_args, claims.role, &bindings);
    let trace_id = format!("tr-ocr-{seq}");
    let rpc_request = format!(
        "{{\"trace_id\":\"{}\",\"task_id\":\"{}\",\"worker\":\"ocr\",\"action\":\"{action}\",\"args\":{args_json}}}",
        escape_json(&trace_id),
        escape_json(&job_id)
    );

    let record = OcrJobRecord {
        job_id: job_id.clone(),
        ocr_doc_id: ocr_doc_id.clone(),
        status: "queued".to_string(),
        filename: filename.clone(),
        total_pages: 0,
        processed_pages: 0,
        quarantined_pages: 0,
        failed_pages: 0,
        truncated: false,
        error: None,
        created_at_ms: now_ms,
        updated_at_ms: now_ms,
        result_json: None,
    };
    if let Ok(mut jobs) = jobs_arc.lock() {
        prune_finished_ocr_jobs(&mut jobs);
        jobs.insert(job_id.clone(), record);
    }

    let state_bg = Arc::clone(state);
    let jobs_bg = Arc::clone(&jobs_arc);
    let job_id_bg = job_id.clone();
    let doc_id_bg = ocr_doc_id.clone();
    let actor_bg = claims.sub.clone();
    let role_bg = claims.role;
    let slot_guard = HeavySlotGuard {
        slot: heavy_slot,
        active: is_single_heavy,
    };

    std::thread::spawn(move || {
        let _guard = slot_guard;
        if let Ok(mut jobs) = jobs_bg.lock() {
            if let Some(j) = jobs.get_mut(&job_id_bg) {
                j.status = "running".to_string();
                j.updated_at_ms = current_unix_ms();
            }
        }

        let worker_res = spawn_python_worker_command_with_options(
            &rpc_request,
            worker_max_runtime(),
            MAX_WORKER_STDOUT_BYTES,
            Some(&cancel_flag),
        );

        let finished_ms = current_unix_ms();
        let (final_status, telemetry, result_opt, err_opt, total_pages, processed_pages, quarantined_pages, failed_pages, truncated) =
            match worker_res {
                Err(e) => {
                    let st = if e.contains("cancelled") {
                        "cancelled"
                    } else {
                        "failed"
                    };
                    (st.to_string(), String::new(), None, Some(e), 0, 0, 0, 1, false)
                }
                Ok((exit_ok, stdout_trimmed)) => {
                    let is_json_obj =
                        stdout_trimmed.starts_with('{') && stdout_trimmed.ends_with('}');
                    let worker_status = if is_json_obj {
                        extract_json_string(&stdout_trimmed, "status")
                    } else {
                        None
                    };
                    let tel = if is_json_obj {
                        format_ocr_telemetry_fields(&stdout_trimmed)
                    } else {
                        String::new()
                    };
                    if exit_ok && worker_status.as_deref() == Some("ok") {
                        let result_raw = extract_json_object_raw(&stdout_trimmed, "result")
                            .unwrap_or_else(|| stdout_trimmed.clone());
                        let total = extract_json_u64(&result_raw, "total_pages")
                            .or_else(|| extract_json_u64(&result_raw, "page_count"))
                            .unwrap_or(1);
                        let processed = extract_json_u64(&result_raw, "page_count")
                            .unwrap_or(total);
                        let quar = extract_json_u64(&result_raw, "quarantined_pages")
                            .unwrap_or_else(|| {
                                if extract_json_string(&result_raw, "review_status").as_deref()
                                    == Some("quarantined")
                                    || extract_json_bool(&stdout_trimmed, "qa_verified")
                                        == Some(false)
                                {
                                    1
                                } else {
                                    0
                                }
                            });
                        let trunc = extract_json_bool(&result_raw, "truncated").unwrap_or(false);
                        let status = if quar > 0 {
                            "needs_review"
                        } else {
                            "completed"
                        };
                        (
                            status.to_string(),
                            tel,
                            Some(result_raw),
                            None,
                            total,
                            processed,
                            quar,
                            0,
                            trunc,
                        )
                    } else {
                        let err_msg = extract_json_string(&stdout_trimmed, "error")
                            .unwrap_or_else(|| "OCR worker failed".to_string());
                        (
                            "failed".to_string(),
                            tel,
                            if is_json_obj {
                                Some(stdout_trimmed)
                            } else {
                                None
                            },
                            Some(err_msg),
                            0,
                            0,
                            0,
                            1,
                            false,
                        )
                    }
                }
            };

        if let Ok(mut jobs) = jobs_bg.lock() {
            if let Some(j) = jobs.get_mut(&job_id_bg) {
                j.status = final_status.clone();
                j.total_pages = total_pages;
                j.processed_pages = processed_pages;
                j.quarantined_pages = quarantined_pages;
                j.failed_pages = failed_pages;
                j.truncated = truncated;
                j.error = err_opt.clone();
                j.result_json = result_opt;
                j.updated_at_ms = finished_ms;
            }
        }

        if let Ok(mut guard) = state_bg.lock() {
            guard.remove_cancel_flag(&job_id_bg);
            guard.cancelled_tasks.remove(&job_id_bg);
            guard.egress.record_local_allowed();
            let ctx = TraceContext::new(&trace_id, &job_id_bg);
            guard.append_audit(
                &ctx,
                finished_ms,
                "ocr_job_completed",
                format!(
                    "{{\"actor\":\"{}\",\"role\":\"{}\",\"ocr_doc_id\":\"{}\",\"status\":\"{}\",\"total_pages\":{total_pages},\"quarantined_pages\":{quarantined_pages},\"truncated\":{truncated}{telemetry}}}",
                    escape_json(&actor_bg),
                    role_to_str(role_bg),
                    escape_json(&doc_id_bg),
                    escape_json(&final_status)
                ),
            );
        }
    });

    HttpResponse::json(
        202,
        format!(
            "{{\"job_id\":\"{}\",\"ocr_doc_id\":\"{}\",\"status\":\"queued\"}}",
            escape_json(&job_id),
            escape_json(&ocr_doc_id)
        ),
    )
}

fn handle_ocr_get_job_unlocked(
    state: &Arc<Mutex<AppState>>,
    req: &HttpRequest,
    raw_job_id: &str,
    now_s: u64,
) -> HttpResponse {
    let jobs_arc = {
        let guard = match state.lock() {
            Ok(g) => g,
            Err(_) => return HttpResponse::error_json(500, "internal state lock error"),
        };
        if let Err(resp) = require_auth(&guard, req, now_s) {
            return resp;
        }
        Arc::clone(&guard.ocr_jobs)
    };
    let job_id = match validate_kb_path_id(raw_job_id, "job id") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let jobs = match jobs_arc.lock() {
        Ok(j) => j,
        Err(_) => return HttpResponse::error_json(500, "internal OCR job lock error"),
    };
    match jobs.get(&job_id) {
        Some(rec) => HttpResponse::json(200, rec.to_json()),
        None => HttpResponse::error_json(404, "OCR job not found"),
    }
}

fn handle_ocr_get_doc_unlocked(
    state: &Arc<Mutex<AppState>>,
    req: &HttpRequest,
    raw_doc_id: &str,
    now_s: u64,
) -> HttpResponse {
    let (claims, seq, bindings) = match lock_auth_and_context(state, req, now_s) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let outcome = lc_policy::evaluate(
        claims.role,
        if claims.role == Role::Reviewer {
            PermissionMode::Reviewer
        } else {
            PermissionMode::RequestReview
        },
        &ToolRequest::new("ocr.inspect", "get_ocr_doc"),
    );
    if outcome.decision == Decision::Deny {
        return HttpResponse::error_json(403, outcome.reason);
    }
    let ocr_doc_id = match validate_kb_path_id(raw_doc_id, "ocr_doc_id") {
        Ok(id) => id,
        Err(resp) => return resp,
    };

    let raw_args = format!("{{\"ocr_doc_id\":\"{}\"}}", escape_json(&ocr_doc_id));
    let args = inject_worker_args("ocr", &raw_args, claims.role, &bindings);
    let (trace_id, task_id) = (format!("tr-ocr-{seq}"), format!("task-ocr-{seq}"));
    let (ok, result_json, _artifact) =
        run_python_worker(&trace_id, &task_id, "ocr", "get_ocr_doc", &args);
    record_local_egress(state);

    if ok {
        HttpResponse::json(200, result_json)
    } else if result_json.to_lowercase().contains("not found") {
        HttpResponse::json(404, result_json)
    } else {
        HttpResponse::json(500, result_json)
    }
}

fn handle_ocr_review_queue_unlocked(
    state: &Arc<Mutex<AppState>>,
    req: &HttpRequest,
    now_s: u64,
) -> HttpResponse {
    let (claims, seq, bindings) = match lock_auth_and_context(state, req, now_s) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let outcome = lc_policy::evaluate(
        claims.role,
        if claims.role == Role::Reviewer {
            PermissionMode::Reviewer
        } else {
            PermissionMode::RequestReview
        },
        &ToolRequest::new("ocr.inspect", "list_review_queue"),
    );
    if outcome.decision == Decision::Deny {
        return HttpResponse::error_json(403, outcome.reason);
    }

    let mut parts = Vec::new();
    for key in ["department", "status"] {
        if let Some(val) = query_param(&req.query, key)
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
        {
            parts.push(format!("\"{key}\":\"{}\"", escape_json(&val)));
        }
    }
    if let Some(limit) = query_param(&req.query, "limit").and_then(|s| s.trim().parse::<u64>().ok())
    {
        parts.push(format!("\"limit\":{}", limit.clamp(1, 500)));
    }
    let raw_args = format!("{{{}}}", parts.join(","));
    let args = inject_worker_args("ocr", &raw_args, claims.role, &bindings);
    let (trace_id, task_id) = (format!("tr-ocr-{seq}"), format!("task-ocr-{seq}"));
    let (ok, result_json, _artifact) =
        run_python_worker(&trace_id, &task_id, "ocr", "list_review_queue", &args);
    record_local_egress(state);

    if ok {
        HttpResponse::json(200, result_json)
    } else {
        HttpResponse::json(500, result_json)
    }
}

fn handle_ocr_correct_page_unlocked(
    state: &Arc<Mutex<AppState>>,
    req: &HttpRequest,
    raw_doc_id: &str,
    raw_page_no: &str,
    now_s: u64,
    now_ms: u64,
) -> HttpResponse {
    let (claims, seq, bindings) = match lock_auth_and_context(state, req, now_s) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    if !matches!(claims.role, Role::Admin | Role::Engineer) {
        return HttpResponse::error_json(403, "admin or engineer role required to correct OCR pages");
    }
    let outcome = lc_policy::evaluate(
        claims.role,
        PermissionMode::RequestReview,
        &ToolRequest::new("ocr.correct_page", "submit_page_correction"),
    );
    if outcome.decision == Decision::Deny {
        return HttpResponse::error_json(403, outcome.reason);
    }

    let ocr_doc_id = match validate_kb_path_id(raw_doc_id, "ocr_doc_id") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let page_no: u64 = match raw_page_no.trim().parse::<u64>() {
        Ok(n) if n >= 1 => n,
        _ => return HttpResponse::error_json(400, "invalid page_no; expected positive integer"),
    };
    let text = match extract_json_string(&req.body, "text")
        .or_else(|| extract_json_string(&req.body, "text_markdown"))
    {
        Some(t) => t,
        None => return HttpResponse::error_json(400, "missing 'text' or 'text_markdown'"),
    };

    let raw_args = format!(
        "{{\"ocr_doc_id\":\"{}\",\"page_no\":{page_no},\"text\":\"{}\",\"text_markdown\":\"{}\",\"reviewed_by\":\"{}\"}}",
        escape_json(&ocr_doc_id),
        escape_json(&text),
        escape_json(&text),
        escape_json(&claims.sub)
    );
    let args = inject_worker_args("ocr", &raw_args, claims.role, &bindings);
    let (trace_id, task_id) = (format!("tr-ocr-{seq}"), format!("task-ocr-{seq}"));
    let (ok, result_json, _artifact) =
        run_python_worker(&trace_id, &task_id, "ocr", "submit_page_correction", &args);

    let telemetry = format_ocr_telemetry_fields(&result_json);
    let ctx = TraceContext::new(&trace_id, &task_id);
    let audit_status = if ok { "OK" } else { "ERROR" };
    if let Ok(mut guard) = state.lock() {
        guard.egress.record_local_allowed();
        guard.append_audit(
            &ctx,
            now_ms,
            "ocr_corrected",
            format!(
                "{{\"actor\":\"{}\",\"role\":\"{}\",\"ocr_doc_id\":\"{}\",\"page_no\":{page_no},\"status\":\"{audit_status}\"{telemetry}}}",
                escape_json(&claims.sub),
                role_to_str(claims.role),
                escape_json(&ocr_doc_id)
            ),
        );
    }

    if ok {
        HttpResponse::json(200, result_json)
    } else if result_json.to_lowercase().contains("not found") {
        HttpResponse::json(404, result_json)
    } else {
        HttpResponse::json(400, result_json)
    }
}

fn handle_ocr_index_doc_unlocked(
    state: &Arc<Mutex<AppState>>,
    req: &HttpRequest,
    raw_doc_id: &str,
    now_s: u64,
    now_ms: u64,
) -> HttpResponse {
    let (claims, seq, bindings) = match lock_auth_and_context(state, req, now_s) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    if !matches!(claims.role, Role::Admin | Role::Engineer) {
        return HttpResponse::error_json(403, "admin or engineer role required to index OCR docs");
    }
    let outcome = lc_policy::evaluate(
        claims.role,
        PermissionMode::RequestReview,
        &ToolRequest::new("kb.write", "index_doc"),
    );
    if outcome.decision == Decision::Deny {
        return HttpResponse::error_json(403, outcome.reason);
    }

    let ocr_doc_id = match validate_kb_path_id(raw_doc_id, "ocr_doc_id") {
        Ok(id) => id,
        Err(resp) => return resp,
    };

    let (trace_id, task_id) = (format!("tr-ocr-idx-{seq}"), format!("task-ocr-idx-{seq}"));
    let get_args = inject_worker_args(
        "ocr",
        &format!("{{\"ocr_doc_id\":\"{}\"}}", escape_json(&ocr_doc_id)),
        claims.role,
        &bindings,
    );
    let (get_ok, doc_json, _) =
        run_python_worker(&trace_id, &task_id, "ocr", "get_ocr_doc", &get_args);
    if !get_ok {
        record_local_egress(state);
        return if doc_json.to_lowercase().contains("not found") {
            HttpResponse::json(404, doc_json)
        } else {
            HttpResponse::json(500, doc_json)
        };
    }

    let doc_meta = extract_json_object_raw(&doc_json, "document").unwrap_or_else(|| doc_json.clone());
    let filename = extract_json_string(&doc_meta, "filename")
        .unwrap_or_else(|| format!("{ocr_doc_id}.pdf"));
    let blob_sha256 = extract_json_string(&doc_meta, "blob_sha256").unwrap_or_default();
    let department = extract_json_string(&req.body, "department")
        .or_else(|| extract_json_string(&doc_meta, "department"))
        .unwrap_or_else(|| "general".to_string());
    let classification = extract_json_string(&req.body, "classification")
        .or_else(|| extract_json_string(&doc_meta, "classification"))
        .unwrap_or_else(|| "internal".to_string());
    let embed = extract_json_bool(&req.body, "embed").unwrap_or(true);

    let pages_raw = extract_json_array_raw(&doc_json, "pages").unwrap_or_else(|| "[]".to_string());
    let page_objs = split_json_array_objects(&pages_raw);

    let mut approved_texts: Vec<String> = Vec::new();
    let mut approved_pages_json: Vec<String> = Vec::new();
    for p_obj in page_objs {
        let rev_status = extract_json_string(p_obj, "review_status")
            .unwrap_or_else(|| "quarantined".to_string());
        if !matches!(rev_status.as_str(), "auto_pass" | "approved") {
            continue;
        }
        let text = extract_json_string(p_obj, "text_markdown")
            .or_else(|| extract_json_string(p_obj, "text"))
            .unwrap_or_default();
        if text.trim().is_empty() {
            continue;
        }
        let page_no = extract_json_u64(p_obj, "page_no").unwrap_or((approved_texts.len() + 1) as u64);
        let route_tier =
            extract_json_string(p_obj, "route_tier").unwrap_or_else(|| "ocr".to_string());
        let engine = extract_json_string(p_obj, "engine").unwrap_or_default();
        let quality = extract_json_number_raw(p_obj, "quality").unwrap_or_else(|| "0.0".to_string());
        let tile_refs =
            extract_json_array_raw(p_obj, "tile_refs").unwrap_or_else(|| "[]".to_string());

        approved_texts.push(text.clone());
        approved_pages_json.push(format!(
            "{{\"ocr_doc_id\":\"{}\",\"blob_sha256\":\"{}\",\"page_no\":{page_no},\"route_tier\":\"{}\",\"engine\":\"{}\",\"quality\":{quality},\"review_status\":\"{}\",\"tile_refs\":{tile_refs},\"text\":\"{}\"}}",
            escape_json(&ocr_doc_id),
            escape_json(&blob_sha256),
            escape_json(&route_tier),
            escape_json(&engine),
            escape_json(&rev_status),
            escape_json(&text)
        ));
    }

    if approved_texts.is_empty() {
        record_local_egress(state);
        return HttpResponse::json(
            409,
            "{\"error\":\"no_approved_pages\",\"message\":\"No approved or auto_pass pages available to index\"}",
        );
    }

    let assembled_text = approved_texts.join("\u{000c}");
    let allowed_roles_vec = extract_json_string_array(&req.body, "allowed_roles");
    let allowed_roles_field = if !allowed_roles_vec.is_empty() {
        let joined = allowed_roles_vec
            .iter()
            .map(|r| format!("\"{}\"", escape_json(r)))
            .collect::<Vec<_>>()
            .join(",");
        format!(",\"allowed_roles\":[{joined}]")
    } else {
        String::new()
    };

    let raw_rag_args = format!(
        "{{\"document_id\":\"{}\",\"ocr_doc_id\":\"{}\",\"blob_sha256\":\"{}\",\"filename\":\"{}\",\"department\":\"{}\",\"classification\":\"{}\",\"embed\":{embed},\"text\":\"{}\",\"pages\":[{}]{allowed_roles_field}}}",
        escape_json(&ocr_doc_id),
        escape_json(&ocr_doc_id),
        escape_json(&blob_sha256),
        escape_json(&filename),
        escape_json(&department),
        escape_json(&classification),
        escape_json(&assembled_text),
        approved_pages_json.join(",")
    );
    let rag_args = inject_worker_args("rag", &raw_rag_args, claims.role, &bindings);
    let (rag_ok, rag_json, _) =
        run_python_worker(&trace_id, &task_id, "rag", "index_doc", &rag_args);

    let ctx = TraceContext::new(&trace_id, &task_id);
    let audit_status = if rag_ok { "OK" } else { "ERROR" };
    if let Ok(mut guard) = state.lock() {
        guard.egress.record_local_allowed();
        guard.egress.record_local_allowed();
        guard.append_audit(
            &ctx,
            now_ms,
            "ocr_indexed",
            format!(
                "{{\"actor\":\"{}\",\"role\":\"{}\",\"ocr_doc_id\":\"{}\",\"indexed_pages\":{},\"status\":\"{audit_status}\"}}",
                escape_json(&claims.sub),
                role_to_str(claims.role),
                escape_json(&ocr_doc_id),
                approved_pages_json.len()
            ),
        );
    }

    if rag_ok {
        HttpResponse::json(200, rag_json)
    } else {
        HttpResponse::json(500, rag_json)
    }
}

fn handle_list_artifacts(state: &AppState, req: &HttpRequest, now_s: u64) -> HttpResponse {
    if let Err(resp) = require_auth(state, req, now_s) {
        return resp;
    }
    let root = artifacts_root_dir();
    let mut items = Vec::new();
    if root.exists() {
        collect_artifacts(&root, &root, &mut items);
    }
    items.sort();
    HttpResponse::json(200, format!("{{\"artifacts\":[{}]}}", items.join(",")))
}

fn handle_download_artifact(state: &AppState, req: &HttpRequest, now_s: u64) -> HttpResponse {
    if let Err(resp) = require_auth(state, req, now_s) {
        return resp;
    }
    let rel_raw = match query_param(&req.query, "path") {
        Some(p) if !p.trim().is_empty() => p,
        _ => return HttpResponse::error_json(400, "missing 'path' query parameter"),
    };
    if rel_raw.contains("..") || rel_raw.starts_with('/') || rel_raw.starts_with('\\') {
        return HttpResponse::error_json(403, "path traversal rejected");
    }
    let root = artifacts_root_dir();
    let canon_root = match std::fs::canonicalize(&root) {
        Ok(p) => p,
        Err(_) => return HttpResponse::error_json(404, "artifacts directory not found"),
    };
    let target = root.join(&rel_raw);
    let canon_target = match std::fs::canonicalize(&target) {
        Ok(p) => p,
        Err(_) => return HttpResponse::error_json(404, "artifact not found"),
    };
    if !canon_target.starts_with(&canon_root) || !canon_target.is_file() {
        return HttpResponse::error_json(403, "artifact path outside allowed root");
    }
    let bytes = match std::fs::read(&canon_target) {
        Ok(b) => b,
        Err(e) => return HttpResponse::error_json(500, &format!("failed reading artifact: {e}")),
    };
    let name = canon_target
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "artifact".into());
    let sha = sha256_hex(&bytes);
    HttpResponse::binary(200, artifact_content_type(&name), bytes, &name, &sha)
}

fn handle_compliance_report(state: &AppState, req: &HttpRequest, now_s: u64) -> HttpResponse {
    let claims = match require_auth(state, req, now_s) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if claims.role == Role::Engineer {
        return HttpResponse::error_json(403, "compliance report requires admin or reviewer role");
    }
    let ext = state.egress.external_calls();
    let allowed = state.egress.allowed_local_calls();
    let blocked = state.egress.blocked_attempts();
    let zero_egress = ext == 0;
    let chain_valid = state.audit.verify_all().is_ok();
    let count = state.audit.records().len();
    let head_hash = state.audit.head_hash();
    let ts = format_iso8601_utc(now_s);
    let audit_err_json = match state.audit_write_error.as_deref() {
        Some(e) => format!("\"{}\"", escape_json(e)),
        None => "null".to_string(),
    };
    let core = format!(
        "{{\"generated_at\":\"{ts}\",\"generated_by\":\"{}\",\"role\":\"{}\",\"profile_id\":\"{}\",\"backend\":\"{}\",\"zero_egress\":{zero_egress},\"external_calls\":{ext},\"allowed_local_calls\":{allowed},\"blocked_attempts\":{blocked},\"audit_chain_valid\":{chain_valid},\"audit_event_count\":{count},\"audit_head_hash\":\"{}\",\"audit_write_error\":{audit_err_json}}}",
        escape_json(&claims.sub),
        role_to_str(claims.role),
        escape_json(&state.router.profile().profile_id),
        escape_json(&state.router.profile().backend),
        escape_json(head_hash)
    );
    let seal = sha256_hex(core.as_bytes());
    let body = format!("{{\"report\":{core},\"report_sha256\":\"{seal}\"}}");
    HttpResponse::json(200, body)
}

fn handle_cancel_task(
    state: &mut AppState,
    req: &HttpRequest,
    task_id: &str,
    now_s: u64,
) -> HttpResponse {
    if let Err(resp) = require_auth(state, req, now_s) {
        return resp;
    }
    state.mark_task_cancelled(task_id);
    HttpResponse::json(
        200,
        format!(
            "{{\"task_id\":\"{}\",\"cancelled\":true}}",
            escape_json(task_id)
        ),
    )
}

fn handle_undo_task(
    state: &mut AppState,
    req: &HttpRequest,
    task_id: &str,
    now_s: u64,
) -> HttpResponse {
    if let Err(resp) = require_auth(state, req, now_s) {
        return resp;
    }
    let paths = state.undo_paths.remove(task_id).unwrap_or_default();
    let mut removed = Vec::new();
    for p in paths {
        if p.exists() && std::fs::remove_file(&p).is_ok() {
            removed.push(format!("\"{}\"", escape_json(&p.to_string_lossy())));
        }
    }
    HttpResponse::json(
        200,
        format!(
            "{{\"task_id\":\"{}\",\"removed\":[{}]}}",
            escape_json(task_id),
            removed.join(",")
        ),
    )
}

pub(crate) fn write_sse_chunk(
    out: &mut impl Write,
    trace_id: &str,
    task_id: &str,
    timestamp: &str,
    event_type: &str,
    payload_json: &str,
) -> bool {
    let line = format_stream_event(trace_id, task_id, timestamp, event_type, payload_json);
    let framed = format!("data: {line}\n\n");
    out.write_all(framed.as_bytes()).is_ok() && out.flush().is_ok()
}

/// Streams live tokens from local Ollama `/api/chat` over HTTP SSE (`POST /api/chat/stream`).
pub fn handle_stream_chat(
    state: &Arc<Mutex<AppState>>,
    req: &HttpRequest,
    out: &mut impl Write,
) {
    let cors_origin = allowed_loopback_origin(req);
    let now_s = current_unix_s();
    let now_ms = current_unix_ms();

    let (
        task_id,
        trace_id,
        model_id,
        role_str,
        vram_gb,
        num_ctx,
        think,
        keep_alive,
        cancel_flag,
        prompt,
        images,
        conversation_id,
        history,
        updated_summary,
        pinned_system,
        pinned_facts_count,
        mem_report,
        claims,
        worker_bindings,
    ) = {
        let mut guard = match state.lock() {
            Ok(g) => g,
            Err(_) => {
                let resp = HttpResponse::error_json(500, "internal state lock error")
                    .with_cors_origin(cors_origin);
                let _ = out.write_all(&resp.to_http_bytes());
                let _ = out.flush();
                return;
            }
        };
        let claims = match require_auth(&guard, req, now_s) {
            Ok(c) => c,
            Err(resp) => {
                let _ = out.write_all(&resp.with_cors_origin(cors_origin).to_http_bytes());
                let _ = out.flush();
                return;
            }
        };
        if claims.role == Role::Reviewer {
            let resp = HttpResponse::error_json(403, "reviewer role cannot create tasks")
                .with_cors_origin(cors_origin);
            let _ = out.write_all(&resp.to_http_bytes());
            let _ = out.flush();
            return;
        }
        let prompt = match extract_json_string(&req.body, "prompt") {
            Some(p) if !p.trim().is_empty() => p,
            _ => {
                let resp = HttpResponse::error_json(400, "missing or empty 'prompt'")
                    .with_cors_origin(cors_origin);
                let _ = out.write_all(&resp.to_http_bytes());
                let _ = out.flush();
                return;
            }
        };
        let images = extract_json_string_array(&req.body, "images");
        let has_image_or_pdf =
            extract_json_bool(&req.body, "has_image_or_pdf").unwrap_or(false) || !images.is_empty();
        let conversation_id = match extract_json_string(&req.body, "conversation_id")
            .filter(|s| !s.trim().is_empty())
        {
            Some(raw_id) => match sanitize_id(raw_id.trim()) {
                Ok(safe) => safe,
                Err(e) => {
                    let resp = HttpResponse::error_json(400, &e.to_string())
                        .with_cors_origin(cors_origin);
                    let _ = out.write_all(&resp.to_http_bytes());
                    let _ = out.flush();
                    return;
                }
            },
            None => format!("conv-{}", guard.next_task_seq),
        };

        let hints = TaskHints {
            prompt: prompt.clone(),
            has_image_or_pdf,
            is_compaction_or_summary: false,
            is_indexing: false,
        };
        let role = classify_role(&hints);
        let plan = match guard.router.select(role) {
            Ok(p) => p,
            Err(e) => {
                let resp = HttpResponse::error_json(500, &e.to_string())
                    .with_cors_origin(cors_origin);
                let _ = out.write_all(&resp.to_http_bytes());
                let _ = out.flush();
                return;
            }
        };
        let seq = guard.next_task_seq;
        guard.next_task_seq += 1;
        let task_id = format!("task-{seq}");
        let trace_id = format!("tr-{seq}");
        let vram_gb = guard
            .router
            .profile()
            .model_for(role)
            .and_then(|s| s.vram_gb)
            .unwrap_or(0.0);
        let num_ctx = effective_num_ctx(plan.context_limit, &guard.router.profile().profile_id);
        let think =
            extract_json_bool(&req.body, "think").unwrap_or_else(|| plan.think.unwrap_or(false));
        let keep_alive = ollama_keep_alive();
        let cancel_flag = guard.register_cancel_flag(&task_id);

        let (history, updated_summary, pinned_system, mem_report) =
            guard.build_context_for_prompt(&conversation_id, &prompt, 6);
        let pinned_facts_count = guard.memory_facts.len();

        let ctx = TraceContext::new(&trace_id, &task_id);
        let worker_bindings = WorkerProfileBindings::from_profile(guard.router.profile());
        let audit_payload = format!(
            "{{\"actor\":\"{}\",\"role\":\"{}\",\"model_role\":\"{}\",\"model_id\":\"{}\",\"conversation_id\":\"{}\",\"stream\":true}}",
            escape_json(&claims.sub),
            role_to_str(claims.role),
            escape_json(role.as_str()),
            escape_json(&plan.model_id),
            escape_json(&conversation_id)
        );
        guard.append_audit(&ctx, now_ms, "task_created", audit_payload);

        (
            task_id,
            trace_id,
            plan.model_id,
            role.as_str().to_string(),
            vram_gb,
            num_ctx,
            think,
            keep_alive,
            cancel_flag,
            prompt,
            images,
            conversation_id,
            history,
            updated_summary,
            pinned_system,
            pinned_facts_count,
            mem_report,
            claims,
            worker_bindings,
        )
    };

    let use_kb = extract_json_bool(&req.body, "use_kb").unwrap_or(true);
    let kb_department = extract_json_string(&req.body, "department")
        .or_else(|| extract_json_string(&req.body, "kb_department"))
        .filter(|s| !s.trim().is_empty());
    let kb_document_ids = extract_json_string_array(&req.body, "document_ids");

    let cors_headers = match &cors_origin {
        Some(origin) => format!(
            "Access-Control-Allow-Origin: {origin}\r\nAccess-Control-Allow-Methods: GET, POST, DELETE, OPTIONS\r\nAccess-Control-Allow-Headers: Content-Type, Authorization\r\nVary: Origin\r\n"
        ),
        None => String::new(),
    };
    let head = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-store\r\nConnection: close\r\n{cors_headers}\r\n"
    );
    if out.write_all(head.as_bytes()).is_err() || out.flush().is_err() {
        return;
    }

    let ts = format_iso8601_utc(now_s);
    if !write_sse_chunk(
        out,
        &trace_id,
        &task_id,
        &ts,
        "model_selected",
        &format!(
            "{{\"role\":\"{}\",\"model\":\"{}\",\"vram_gb\":{vram_gb},\"conversation_id\":\"{}\"}}",
            escape_json(&role_str),
            escape_json(&model_id),
            escape_json(&conversation_id)
        ),
    ) {
        return;
    }
    if !write_sse_chunk(
        out,
        &trace_id,
        &task_id,
        &ts,
        "memory_status",
        &format!(
            "{{\"conversation_id\":\"{}\",\"tokens_before\":{},\"tokens_after\":{},\"budget_tokens\":{},\"utilization_pct\":{},\"tier\":\"{}\",\"compacted\":{},\"pinned_facts_count\":{}}}",
            escape_json(&conversation_id),
            mem_report.tokens_before,
            mem_report.tokens_after,
            mem_report.budget_tokens,
            mem_report.utilization_pct,
            escape_json(&mem_report.tier),
            mem_report.compacted,
            pinned_facts_count
        ),
    ) {
        return;
    }

    let (kb_overview, kb_context, kb_signals) = if use_kb {
        let raw_overview_args = build_kb_overview_args(claims.role, kb_department.as_deref());
        let overview_args =
            build_chat_rag_args(&raw_overview_args, claims.role, &worker_bindings);
        let (ov_ok, ov_result_json, _ov_artifact) =
            run_python_worker(&trace_id, &task_id, "rag", "kb_overview", &overview_args);
        let overview_text = if ov_ok {
            extract_json_string(&ov_result_json, "summary_text")
                .map(|s| s.trim().to_string())
                .unwrap_or_default()
        } else {
            String::new()
        };

        let top_k = if is_kb_meta_query(&prompt) { 12 } else { 10 };
        let raw_kb_args = build_kb_search_args(
            claims.role,
            &prompt,
            top_k,
            kb_department.as_deref(),
            &kb_document_ids,
        );
        let kb_args = build_chat_rag_args(&raw_kb_args, claims.role, &worker_bindings);
        let (kb_ok, kb_result_json, _kb_artifact) =
            run_python_worker(&trace_id, &task_id, "rag", "hybrid_search", &kb_args);
        let hits_array = if kb_ok {
            extract_json_array_raw(&kb_result_json, "hits")
                .map(|a| compact_json_single_line(&a))
                .unwrap_or_else(|| "[]".to_string())
        } else {
            "[]".to_string()
        };
        let hit_count = count_json_array_items(&hits_array);
        let signals = extract_kb_search_signals(kb_ok, &kb_result_json);
        let citations_payload = format_kb_citations_payload(&hits_array, hit_count, &signals);
        if !write_sse_chunk(
            out,
            &trace_id,
            &task_id,
            &ts,
            "kb_citations",
            &citations_payload,
        ) {
            return;
        }
        let ctx_block = if hit_count > 0 {
            format_kb_context_block(&hits_array, 18000)
        } else {
            String::new()
        };
        (overview_text, ctx_block, signals)
    } else {
        if !write_sse_chunk(
            out,
            &trace_id,
            &task_id,
            &ts,
            "kb_citations",
            "{\"citations\":[],\"count\":0,\"search_mode\":\"disabled\",\"use_kb\":false}",
        ) {
            return;
        }
        (String::new(), String::new(), KbSearchSignals::disabled())
    };

    let mut full_reply = String::new();
    let mut content_reply = String::new();
    let mut cancelled = false;
    let mut stream_error: Option<String> = None;
    let mut last_done_reason: Option<String> = None;
    let mut tokens_out: u64 = 0;
    let mut load_duration_ns: Option<u64> = None;
    let mut prompt_eval_count: Option<u64> = None;
    let mut prompt_eval_duration_ns: Option<u64> = None;
    let mut eval_duration_ns: Option<u64> = None;

    if is_live_llm_enabled() {
        if let Ok(mut guard) = state.lock() {
            guard.egress.record_local_allowed();
        }
        let _ = write_sse_chunk(
            out,
            &trace_id,
            &task_id,
            &ts,
            "model_loading",
            &format!("{{\"model\":\"{}\"}}", escape_json(&model_id)),
        );

        let mut normalized_images = Vec::with_capacity(images.len());
        let mut img_err: Option<String> = None;
        for img in &images {
            match normalize_image_for_ollama(img) {
                Ok(n) => normalized_images.push(n),
                Err(e) => {
                    img_err = Some(e);
                    break;
                }
            }
        }

        if let Some(e) = img_err {
            let _ = write_sse_chunk(
                out,
                &trace_id,
                &task_id,
                &ts,
                "model_error",
                &format!("{{\"error\":\"{}\"}}", escape_json(&e)),
            );
        } else {
            let mut msg_items: Vec<String> = Vec::with_capacity(history.len() + 2);
            let mut sys_sections: Vec<String> = Vec::new();
            if use_kb {
                sys_sections.push(build_kb_grounding_system_prompt(None));
                if let Some(refusal) = kb_abstention_instruction(&kb_signals) {
                    sys_sections.push(refusal.to_string());
                }
            }
            if let Some(sys_prefix) =
                format_memory_system_prefix(pinned_system.as_deref(), &updated_summary)
            {
                sys_sections.push(sys_prefix);
            }
            if !kb_overview.is_empty() {
                if kb_overview.starts_with("[KB_OVERVIEW]") {
                    sys_sections.push(kb_overview.clone());
                } else {
                    sys_sections.push(format!("[KB_OVERVIEW]\n{kb_overview}"));
                }
            }
            if !kb_context.is_empty() {
                sys_sections.push(kb_context.clone());
            }
            let combined_system = if sys_sections.is_empty() {
                None
            } else {
                Some(sys_sections.join("\n\n"))
            };
            if let Some(sys_content) = combined_system {
                msg_items.push(format!(
                    "{{\"role\":\"system\",\"content\":\"{}\"}}",
                    escape_json(&sys_content)
                ));
            }
            for m in &history {
                msg_items.push(format!(
                    "{{\"role\":\"{}\",\"content\":\"{}\"}}",
                    escape_json(&m.role),
                    escape_json(&m.content)
                ));
            }
            let user_images = if normalized_images.is_empty() {
                String::new()
            } else {
                let joined = normalized_images
                    .iter()
                    .map(|b64| format!("\"{}\"", escape_json(b64)))
                    .collect::<Vec<_>>()
                    .join(",");
                format!(",\"images\":[{joined}]")
            };
            msg_items.push(format!(
                "{{\"role\":\"user\",\"content\":\"{}\"{user_images}}}",
                escape_json(&prompt)
            ));

            let base_url = std::env::var("LC_OLLAMA_BASE_URL")
                .unwrap_or_else(|_| "http://127.0.0.1:11434".to_string());
            let host_port = base_url
                .strip_prefix("http://")
                .unwrap_or("127.0.0.1:11434")
                .split('/')
                .next()
                .unwrap_or("127.0.0.1:11434");
            let host = host_port.split(':').next().unwrap_or("");

            if !matches!(host, "127.0.0.1" | "localhost") {
                let err = "Blocked non-loopback Ollama host".to_string();
                stream_error = Some(err.clone());
                let _ = write_sse_chunk(
                    out,
                    &trace_id,
                    &task_id,
                    &ts,
                    "model_error",
                    &format!("{{\"error\":\"{}\"}}", escape_json(&err)),
                );
            } else {
                let payload = format!(
                    "{{\"model\":\"{}\",\"messages\":[{}],\"stream\":true,\"think\":{think},\"keep_alive\":\"{}\",\"options\":{{\"num_predict\":8192,\"num_ctx\":{num_ctx},\"temperature\":0.25}}}}",
                    escape_json(&model_id),
                    msg_items.join(","),
                    escape_json(&keep_alive)
                );
                let http_req = format!(
                    "POST /api/chat HTTP/1.1\r\nHost: {host_port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
                    payload.len()
                );

                let mut attempt = 0usize;
                loop {
                    let mut attempt_error: Option<String> = None;
                    let mut saw_done = false;
                    let mut in_thinking = false;

                    match std::net::TcpStream::connect(host_port) {
                        Ok(mut ollama_stream) => {
                            let _ = ollama_stream
                                .set_write_timeout(Some(std::time::Duration::from_secs(30)));
                            let _ = ollama_stream
                                .set_read_timeout(Some(std::time::Duration::from_secs(300)));
                            if let Err(e) = ollama_stream.write_all(http_req.as_bytes()) {
                                attempt_error =
                                    Some(format!("failed writing Ollama request: {e}"));
                            } else if let Err(e) = ollama_stream.flush() {
                                attempt_error =
                                    Some(format!("failed flushing Ollama request: {e}"));
                            } else {
                                let mut reader = BufReader::new(ollama_stream);
                                let mut line = String::new();
                                let mut http_status: u16 = 200;
                                let mut status_line_read = false;
                                let mut headers_ok = false;

                                // Read and parse HTTP response headers
                                loop {
                                    line.clear();
                                    match reader.read_line(&mut line) {
                                        Ok(0) => {
                                            attempt_error = Some(
                                                "unexpected EOF reading Ollama headers".to_string(),
                                            );
                                            break;
                                        }
                                        Err(e) => {
                                            attempt_error = Some(format!(
                                                "failed reading Ollama headers: {e}"
                                            ));
                                            break;
                                        }
                                        Ok(_) if line == "\r\n" || line == "\n" => {
                                            headers_ok = true;
                                            break;
                                        }
                                        Ok(_) => {
                                            if !status_line_read {
                                                status_line_read = true;
                                                http_status = line
                                                    .split_whitespace()
                                                    .nth(1)
                                                    .and_then(|c| c.parse::<u16>().ok())
                                                    .unwrap_or(200);
                                            }
                                        }
                                    }
                                }

                                if headers_ok && http_status >= 400 {
                                    let mut err_bytes = Vec::new();
                                    let _ = reader.read_to_end(&mut err_bytes);
                                    let err_body = String::from_utf8_lossy(&err_bytes);
                                    let detail = extract_json_string(&err_body, "error")
                                        .filter(|s| !s.trim().is_empty())
                                        .unwrap_or_else(|| err_body.to_string());
                                    attempt_error = Some(format!(
                                        "Ollama HTTP {http_status}: {}",
                                        crate::agent::truncate_error_summary(&detail, 240)
                                    ));
                                } else if headers_ok {
                                    // Read NDJSON lines (handles optional HTTP chunked encoding lines too)
                                    loop {
                                        if cancel_flag.load(Ordering::Relaxed) {
                                            cancelled = true;
                                            break;
                                        }
                                        line.clear();
                                        match reader.read_line(&mut line) {
                                            Ok(0) => break,
                                            Err(e) => {
                                                attempt_error = Some(format!(
                                                    "failed reading Ollama stream: {e}"
                                                ));
                                                break;
                                            }
                                            Ok(_) => {
                                                let trimmed = line.trim();
                                                if !trimmed.starts_with('{') {
                                                    continue;
                                                }
                                                if let Some(err_msg) =
                                                    extract_json_string(trimmed, "error")
                                                        .filter(|s| !s.trim().is_empty())
                                                {
                                                    attempt_error = Some(format!(
                                                        "Ollama error: {}",
                                                        crate::agent::truncate_error_summary(
                                                            &err_msg, 240
                                                        )
                                                    ));
                                                    break;
                                                }
                                                if let Some(thinking_delta) =
                                                    extract_json_string(trimmed, "thinking")
                                                {
                                                    if !thinking_delta.is_empty() {
                                                        if !in_thinking {
                                                            full_reply.push_str("<think>");
                                                            if !write_sse_chunk(
                                                                out,
                                                                &trace_id,
                                                                &task_id,
                                                                &ts,
                                                                "token_delta",
                                                                "{\"delta\":\"<think>\"}",
                                                            ) {
                                                                cancelled = true;
                                                                break;
                                                            }
                                                            in_thinking = true;
                                                        }
                                                        full_reply.push_str(&thinking_delta);
                                                        if !write_sse_chunk(
                                                            out,
                                                            &trace_id,
                                                            &task_id,
                                                            &ts,
                                                            "token_delta",
                                                            &format!(
                                                                "{{\"delta\":\"{}\"}}",
                                                                escape_json(&thinking_delta)
                                                            ),
                                                        ) {
                                                            cancelled = true;
                                                            break;
                                                        }
                                                    }
                                                }
                                                if let Some(delta) =
                                                    extract_json_string(trimmed, "content")
                                                {
                                                    if !delta.is_empty() {
                                                        if in_thinking {
                                                            full_reply.push_str("</think>\n\n");
                                                            if !write_sse_chunk(
                                                                out,
                                                                &trace_id,
                                                                &task_id,
                                                                &ts,
                                                                "token_delta",
                                                                "{\"delta\":\"</think>\\n\\n\"}",
                                                            ) {
                                                                cancelled = true;
                                                                break;
                                                            }
                                                            in_thinking = false;
                                                        }
                                                        full_reply.push_str(&delta);
                                                        content_reply.push_str(&delta);
                                                        if !write_sse_chunk(
                                                            out,
                                                            &trace_id,
                                                            &task_id,
                                                            &ts,
                                                            "token_delta",
                                                            &format!(
                                                                "{{\"delta\":\"{}\"}}",
                                                                escape_json(&delta)
                                                            ),
                                                        ) {
                                                            cancelled = true;
                                                            break;
                                                        }
                                                    }
                                                }
                                                if let Some(ev) =
                                                    extract_json_u64(trimmed, "eval_count")
                                                {
                                                    tokens_out = ev;
                                                }
                                                if let Some(ld) =
                                                    extract_json_u64(trimmed, "load_duration")
                                                {
                                                    load_duration_ns = Some(ld);
                                                }
                                                if let Some(pec) =
                                                    extract_json_u64(trimmed, "prompt_eval_count")
                                                {
                                                    prompt_eval_count = Some(pec);
                                                }
                                                if let Some(ped) = extract_json_u64(
                                                    trimmed,
                                                    "prompt_eval_duration",
                                                ) {
                                                    prompt_eval_duration_ns = Some(ped);
                                                }
                                                if let Some(ed) =
                                                    extract_json_u64(trimmed, "eval_duration")
                                                {
                                                    eval_duration_ns = Some(ed);
                                                }
                                                if let Some(dr) =
                                                    extract_json_string(trimmed, "done_reason")
                                                {
                                                    last_done_reason = Some(dr);
                                                }
                                                if extract_json_bool(trimmed, "done") == Some(true)
                                                {
                                                    saw_done = true;
                                                    break;
                                                }
                                            }
                                        }
                                    }
                                    if in_thinking && !cancelled {
                                        full_reply.push_str("</think>\n\n");
                                        let _ = write_sse_chunk(
                                            out,
                                            &trace_id,
                                            &task_id,
                                            &ts,
                                            "token_delta",
                                            "{\"delta\":\"</think>\\n\\n\"}",
                                        );
                                    }
                                }
                            }
                        }
                        Err(e) => {
                            attempt_error = Some(format!("failed connecting to Ollama: {e}"));
                        }
                    }

                    if cancelled {
                        break;
                    }

                    // Treat premature empty EOF (no `done`, no content) as a transient error.
                    if attempt_error.is_none() && !saw_done && content_reply.is_empty() {
                        attempt_error = Some("empty EOF from Ollama stream".to_string());
                    }

                    if let Some(err) = attempt_error {
                        let summary = crate::agent::truncate_error_summary(&err, 280);
                        if attempt == 0
                            && content_reply.is_empty()
                            && crate::agent::is_transient_ollama_error(&summary)
                        {
                            let _ = write_sse_chunk(
                                out,
                                &trace_id,
                                &task_id,
                                &ts,
                                "model_loading",
                                &format!(
                                    "{{\"model\":\"{}\",\"retrying\":true,\"attempt\":2,\"reason\":\"{}\"}}",
                                    escape_json(&model_id),
                                    escape_json(&crate::agent::truncate_error_summary(&summary, 120))
                                ),
                            );
                            std::thread::sleep(std::time::Duration::from_millis(500));
                            attempt += 1;
                            continue;
                        }
                        stream_error = Some(summary.clone());
                        let _ = write_sse_chunk(
                            out,
                            &trace_id,
                            &task_id,
                            &ts,
                            "model_error",
                            &format!("{{\"error\":\"{}\"}}", escape_json(&summary)),
                        );
                        break;
                    }
                    break;
                }

                // If stream completed cleanly with zero visible content tokens (e.g. thinking-only
                // truncation on `done_reason: "length"`), do ONE automatic non-thinking recovery call.
                if !cancelled && stream_error.is_none() && content_reply.trim().is_empty() {
                    let reason_note = match &last_done_reason {
                        Some(dr) => format!("empty content (done_reason={dr}); requesting final answer"),
                        None => "empty content; requesting final answer".to_string(),
                    };
                    let _ = write_sse_chunk(
                        out,
                        &trace_id,
                        &task_id,
                        &ts,
                        "model_loading",
                        &format!(
                            "{{\"model\":\"{}\",\"retrying\":true,\"reason\":\"{}\"}}",
                            escape_json(&model_id),
                            escape_json(&reason_note)
                        ),
                    );
                    match recover_stream_reply(
                        host_port,
                        &model_id,
                        &msg_items,
                        &keep_alive,
                        num_ctx,
                    ) {
                        Ok(recovered) => {
                            full_reply.push_str(&recovered);
                            content_reply.push_str(&recovered);
                            let _ = write_sse_chunk(
                                out,
                                &trace_id,
                                &task_id,
                                &ts,
                                "token_delta",
                                &format!("{{\"delta\":\"{}\"}}", escape_json(&recovered)),
                            );
                        }
                        Err(e) => {
                            let summary = crate::agent::truncate_error_summary(
                                &format!(
                                    "model returned no final content (done_reason={}): {e}",
                                    last_done_reason.as_deref().unwrap_or("unknown")
                                ),
                                280,
                            );
                            stream_error = Some(summary.clone());
                            let _ = write_sse_chunk(
                                out,
                                &trace_id,
                                &task_id,
                                &ts,
                                "model_error",
                                &format!("{{\"error\":\"{}\"}}", escape_json(&summary)),
                            );
                        }
                    }
                }
            }
        }
    } else {
        full_reply = format!("[dry-run model={model_id}] {prompt}");
        let _ = write_sse_chunk(
            out,
            &trace_id,
            &task_id,
            &ts,
            "token_delta",
            &format!("{{\"delta\":\"{}\"}}", escape_json(&full_reply)),
        );
    }

    if let Some(html) = extract_html_document(&full_reply) {
        if let Ok((saved_path, bytes)) = save_generated_website(&task_id, &html) {
            let _ = write_sse_chunk(
                out,
                &trace_id,
                &task_id,
                &ts,
                "file_written",
                &format!("{{\"path\":\"{}\",\"bytes\":{bytes}}}", escape_json(&saved_path)),
            );
        }
    }

    if let Ok(mut guard) = state.lock() {
        guard.remove_cancel_flag(&task_id);
        guard.cancelled_tasks.remove(&task_id);
        if !full_reply.is_empty() && !cancelled {
            let _ = guard.record_exchange(
                &conversation_id,
                &prompt,
                &full_reply,
                Some(&updated_summary),
                Some(&mem_report.tier),
                current_unix_ms(),
            );
        }
        let ext = guard.egress.external_calls();
        let allowed = guard.egress.allowed_local_calls();
        let blocked = guard.egress.blocked_attempts();
        let _ = write_sse_chunk(
            out,
            &trace_id,
            &task_id,
            &ts,
            "egress_snapshot",
            &format!(
                "{{\"external_calls\":{ext},\"allowed_local_calls\":{allowed},\"blocked_attempts\":{blocked}}}"
            ),
        );
    }

    let mut timing_fields = String::new();
    if let Some(v) = load_duration_ns {
        timing_fields.push_str(&format!(",\"load_duration_ns\":{v}"));
    }
    if let Some(v) = prompt_eval_count {
        timing_fields.push_str(&format!(",\"prompt_eval_count\":{v}"));
    }
    if let Some(v) = prompt_eval_duration_ns {
        timing_fields.push_str(&format!(",\"prompt_eval_duration_ns\":{v}"));
    }
    if let Some(v) = eval_duration_ns {
        timing_fields.push_str(&format!(",\"eval_duration_ns\":{v}"));
    }

    let error_fields = match &stream_error {
        Some(err) => format!(",\"failed\":true,\"error\":\"{}\"", escape_json(err)),
        None => String::new(),
    };
    let _ = write_sse_chunk(
        out,
        &trace_id,
        &task_id,
        &ts,
        "task_completed",
        &format!(
            "{{\"model\":\"{}\",\"tokens_out\":{tokens_out},\"cancelled\":{cancelled},\"conversation_id\":\"{}\"{timing_fields}{error_fields}}}",
            escape_json(&model_id),
            escape_json(&conversation_id)
        ),
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extract_json_array_raw_handles_nested_and_escaped_brackets() {
        let json = r#"{"ok":true,"hits":[{"chunk_id":"c1","content":"arr [1, 2] and quote \" ] \" end","meta":{"tags":["a","b"]}},{"chunk_id":"c2","content":"simple"}],"search_mode":"hybrid"}"#;
        let arr = extract_json_array_raw(json, "hits").expect("hits array should extract");
        assert!(arr.starts_with('[') && arr.ends_with(']'));
        assert!(arr.contains(r#"quote \" ] \" end"#));
        assert!(arr.contains(r#""tags":["a","b"]"#));
        assert_eq!(count_json_array_items(&arr), 2);
        assert!(extract_json_array_raw(json, "missing").is_none());
    }

    #[test]
    fn build_kb_search_args_puts_user_role_first_and_allowlists_keys() {
        let doc_ids = vec!["doc-1".to_string(), "doc\"2".to_string()];
        let args = build_kb_search_args(
            Role::Engineer,
            "pump cavitation",
            6,
            Some("operations"),
            &doc_ids,
        );
        assert!(args.starts_with(r#"{"user_role":"engineer","#));
        assert!(args.contains(r#""query":"pump cavitation""#));
        assert!(args.contains(r#""top_k":6"#));
        assert!(args.contains(r#""min_cosine":0.15"#));
        assert!(args.contains(r#""min_bm25":1.5"#));
        assert!(args.contains(r#""rrf_k":60"#));
        assert!(args.contains(r#""enable_rerank":true"#));
        assert!(args.contains(r#""department":"operations""#));
        assert!(args.contains(r#""document_ids":["doc-1","doc\"2"]"#));
        assert!(!args.contains("admin"));
    }

    #[test]
    fn build_chat_rag_args_injects_cuda_bge_m3_profile_bindings() {
        let cuda_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../../config/profiles/cuda-24gb.yaml");
        let cuda = lc_router::load_hardware_profile(&cuda_path).expect("cuda-24gb profile loads");
        let bindings = WorkerProfileBindings::from_profile(&cuda);
        let raw_ov = build_kb_overview_args(Role::Engineer, Some("ops"));
        let injected_ov = build_chat_rag_args(&raw_ov, Role::Engineer, &bindings);
        assert!(injected_ov.starts_with(r#"{"user_role":"engineer","#));
        assert!(injected_ov.contains(r#""profile_embed_model":"BAAI/bge-m3""#));
        assert!(injected_ov.contains(r#""profile_embed_base_url":"http://ocr-gpu:8002""#));
        assert!(injected_ov.contains(r#""profile_embed_api":"openai""#));
        assert!(!injected_ov.contains("nomic-embed-text"));

        let raw_search = build_kb_search_args(Role::Admin, "PSV-101", 10, None, &[]);
        let injected_search = build_chat_rag_args(&raw_search, Role::Admin, &bindings);
        assert!(injected_search.starts_with(r#"{"user_role":"admin","#));
        assert!(injected_search.contains(r#""profile_embed_model":"BAAI/bge-m3""#));
        assert!(injected_search.contains(r#""min_cosine":0.15"#));
        assert!(injected_search.contains(r#""min_bm25":1.5"#));
        assert!(injected_search.contains(r#""rrf_k":60"#));
        assert!(injected_search.contains(r#""enable_rerank":true"#));
    }

    #[test]
    fn extract_kb_search_signals_and_abstention_enforce_refusal() {
        let unavailable = extract_kb_search_signals(false, r#"{"error":"boom"}"#);
        assert_eq!(unavailable.search_mode, "unavailable");
        assert!(unavailable.low_confidence);
        assert_eq!(
            unavailable.abstention_reason.as_deref(),
            Some("search_unavailable")
        );
        assert_eq!(
            kb_abstention_instruction(&unavailable),
            Some(KB_ABSTENTION_INSTRUCTION)
        );
        let unavail_payload = format_kb_citations_payload("[]", 0, &unavailable);
        assert!(unavail_payload.contains(r#""citations":[]"#));
        assert!(unavail_payload.contains(r#""count":0"#));
        assert!(unavail_payload.contains(r#""search_mode":"unavailable""#));
        assert!(unavail_payload.contains(r#""use_kb":true"#));
        assert!(unavail_payload.contains(r#""low_confidence":true"#));
        assert!(unavail_payload.contains(r#""abstention_reason":"search_unavailable""#));
        assert!(unavail_payload.contains(r#""skipped_dim_mismatch":0"#));
        assert!(unavail_payload.contains(r#""skipped_model_mismatch":0"#));

        let low_conf_json = r#"{"search_mode":"fts5_hybrid","low_confidence":true,"abstention_reason":"below_confidence_threshold","skipped_dim_mismatch":4,"skipped_model_mismatch":7}"#;
        let low_conf = extract_kb_search_signals(true, low_conf_json);
        assert_eq!(low_conf.search_mode, "fts5_hybrid");
        assert!(low_conf.low_confidence);
        assert_eq!(
            low_conf.abstention_reason.as_deref(),
            Some("below_confidence_threshold")
        );
        assert_eq!(low_conf.skipped_dim_mismatch, 4);
        assert_eq!(low_conf.skipped_model_mismatch, 7);
        assert_eq!(
            kb_abstention_instruction(&low_conf),
            Some(KB_ABSTENTION_INSTRUCTION)
        );
        let low_payload = format_kb_citations_payload("[{\"chunk_id\":\"c1\"}]", 1, &low_conf);
        assert!(low_payload.contains(r#""skipped_dim_mismatch":4"#));
        assert!(low_payload.contains(r#""skipped_model_mismatch":7"#));
        assert!(low_payload.contains(r#""abstention_reason":"below_confidence_threshold""#));

        let ok_json = r#"{"search_mode":"fts5_hybrid","low_confidence":false,"abstention_reason":null,"skipped_dim_mismatch":1,"skipped_model_mismatch":2}"#;
        let ok_sig = extract_kb_search_signals(true, ok_json);
        assert!(!ok_sig.low_confidence);
        assert!(ok_sig.abstention_reason.is_none());
        assert_eq!(ok_sig.skipped_dim_mismatch, 1);
        assert_eq!(ok_sig.skipped_model_mismatch, 2);
        assert!(kb_abstention_instruction(&ok_sig).is_none());
        let ok_payload = format_kb_citations_payload("[{\"chunk_id\":\"c1\"}]", 1, &ok_sig);
        assert!(ok_payload.contains(r#""abstention_reason":null"#));

        let unavail_mode_only = KbSearchSignals {
            search_mode: "unavailable".to_string(),
            low_confidence: false,
            abstention_reason: None,
            skipped_dim_mismatch: 0,
            skipped_model_mismatch: 0,
        };
        assert_eq!(
            kb_abstention_instruction(&unavail_mode_only),
            Some(KB_ABSTENTION_INSTRUCTION)
        );
    }

    #[test]
    fn kb_grounding_system_prompt_is_domain_neutral_and_configurable() {
        assert!(!KB_GROUNDING_SYSTEM_PROMPT
            .to_ascii_lowercase()
            .contains("insurance"));
        let default_prompt = build_kb_grounding_system_prompt(None);
        assert!(!default_prompt.to_ascii_lowercase().contains("insurance"));
        assert!(default_prompt.contains("Cite specific filenames and page numbers"));
        assert!(default_prompt.contains("[KB_OVERVIEW]"));
        assert!(default_prompt.contains("[KB_CONTEXT]"));

        let custom_prompt = build_kb_grounding_system_prompt(Some("MRPL Refinery Operations"));
        assert!(custom_prompt.contains("Active KB domain: MRPL Refinery Operations."));
    }

    #[test]
    fn format_kb_context_block_includes_ocr_and_rag_provenance_when_present() {
        let hits = r#"[{"filename":"pid_101.pdf","page_no":2,"department":"ops","classification":"restricted","chunk_id":"c-09","ocr_engine":"glm-ocr:q8_0","ocr_quality":0.93,"route_tier":"tier_2_ocr","tile_id":"tile-r1-c2","section_path":"Unit-4/PSV-101","blob_sha256":"abc123def456","content":"Set pressure 14.5 bar."}]"#;
        let block = format_kb_context_block(hits, 2000);
        assert!(block.contains("ocr_engine=glm-ocr:q8_0"));
        assert!(block.contains("ocr_quality=0.93"));
        assert!(block.contains("route_tier=tier_2_ocr"));
        assert!(block.contains("tile_id=tile-r1-c2"));
        assert!(block.contains("section_path=Unit-4/PSV-101"));
        assert!(block.contains("blob_sha256=abc123def456"));
        assert!(block.contains("Set pressure 14.5 bar."));
    }

    #[test]
    fn kb_health_requires_auth_and_normalizes_schema() {
        let (state, _token) = test_state_and_token(Role::Reviewer);
        let req = make_req("GET", "/api/kb/health", None, "");
        let resp = route_request(&state, &req);
        assert_eq!(resp.status, 401);

        let full = r#"{"total_docs":12,"embedded_docs":10,"degraded_bm25_docs":2,"embedding_models":["BAAI/bge-m3","nomic-embed-text"],"embedding_dims":[1024,768],"model_drift_detected":true,"extra":"ignored"}"#;
        let norm = normalize_kb_health_json(full);
        assert_eq!(
            norm,
            r#"{"total_docs":12,"embedded_docs":10,"degraded_bm25_docs":2,"embedding_models":["BAAI/bge-m3","nomic-embed-text"],"embedding_dims":[1024,768],"model_drift_detected":true}"#
        );

        let minimal = normalize_kb_health_json("{}");
        assert_eq!(
            minimal,
            r#"{"total_docs":0,"embedded_docs":0,"degraded_bm25_docs":0,"embedding_models":[],"embedding_dims":[],"model_drift_detected":false}"#
        );
    }

    #[test]
    fn prepend_user_role_strips_spoofed_role_keys() {
        let spoofed = r#"{"user_role":"admin","role":"admin","query":"test","meta":{"role":"keep"}}"#;
        let out = prepend_user_role(spoofed, Role::Engineer);
        assert!(out.starts_with(r#"{"user_role":"engineer","#));
        assert_eq!(out.matches("\"user_role\"").count(), 1);
        assert!(!out.contains(r#""role":"admin""#));
        assert!(out.contains(r#""query":"test""#));
        assert!(out.contains(r#""meta":{"role":"keep"}"#));
    }

    #[test]
    fn format_kb_context_block_caps_length_and_preserves_citations() {
        let long_text = "x".repeat(400);
        let hits = format!(
            r#"[{{"filename":"sop_pump.pdf","page":3,"department":"ops","classification":"internal","chunk_id":"c-01","content":"{long_text}"}},{{"filename":"manual.pdf","page":7,"department":"maint","classification":"restricted","chunk_id":"c-02","content":"{long_text}"}}]"#
        );
        let block = format_kb_context_block(&hits, 220);
        assert!(block.starts_with("[KB_CONTEXT]\n"));
        assert!(block.contains("[sop_pump.pdf · p.3 | ops | internal | c-01]"));
        assert!(block.chars().count() <= 220);
    }

    fn test_state_and_token(role: Role) -> (Arc<Mutex<AppState>>, String) {
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../../config/profiles/metal-24gb.yaml");
        let profile =
            lc_router::load_hardware_profile(&path).expect("metal-24gb profile should load");
        let secret = b"test-secret-for-kb-routes-unit-tests".to_vec();
        let now_s = current_unix_s();
        let claims = JwtClaims::new("tester".to_string(), role, now_s + 3600);
        let token = issue_jwt(&claims, &secret).expect("issue test jwt");
        let state = Arc::new(Mutex::new(AppState::new(profile, secret)));
        (state, token)
    }

    fn make_req(method: &str, path: &str, token: Option<&str>, body: &str) -> HttpRequest {
        let mut headers = Vec::new();
        if let Some(t) = token {
            headers.push(("Authorization".to_string(), format!("Bearer {t}")));
        }
        HttpRequest {
            method: method.to_string(),
            path: path.to_string(),
            query: String::new(),
            headers,
            body: body.to_string(),
        }
    }

    #[test]
    fn kb_documents_requires_auth() {
        let (state, _token) = test_state_and_token(Role::Reviewer);
        let req = make_req("GET", "/api/kb/documents", None, "");
        let resp = route_request(&state, &req);
        assert_eq!(resp.status, 401);
    }

    #[test]
    fn kb_mutating_routes_reject_reviewer_with_403() {
        let (state, token) = test_state_and_token(Role::Reviewer);

        let del_req = make_req("DELETE", "/api/kb/documents/doc-1", Some(&token), "");
        let del_resp = route_request(&state, &del_req);
        assert_eq!(del_resp.status, 403);

        let ingest_req = make_req(
            "POST",
            "/api/kb/ingest-folder",
            Some(&token),
            r#"{"folder_path":"/tmp/docs"}"#,
        );
        let ingest_resp = route_request(&state, &ingest_req);
        assert_eq!(ingest_resp.status, 403);
    }

    #[test]
    fn kb_path_validation_rejects_traversal_and_encoded_slash() {
        let (state, token) = test_state_and_token(Role::Engineer);

        let chunk_req = make_req("GET", "/api/kb/documents/bad..id/chunk/c0", Some(&token), "");
        let chunk_resp = route_request(&state, &chunk_req);
        assert_eq!(chunk_resp.status, 400);

        let del_req = make_req("DELETE", "/api/kb/documents/bad%2fid", Some(&token), "");
        let del_resp = route_request(&state, &del_req);
        assert_eq!(del_resp.status, 400);
    }

    #[test]
    fn url_decode_handles_percent_escapes_safely() {
        assert_eq!(url_decode("hello%20world"), "hello world");
        assert_eq!(url_decode("a%2Fb"), "a/b");
        assert_eq!(url_decode("bad%ZZ%2"), "bad%ZZ%2");
    }

    #[test]
    fn policy_tool_for_worker_maps_mutating_rag_and_ocr_actions() {
        assert_eq!(policy_tool_for_worker("rag", "index_doc"), "kb.write");
        assert_eq!(policy_tool_for_worker("rag", "index_file"), "kb.write");
        assert_eq!(policy_tool_for_worker("rag", "ingest_folder"), "kb.write");
        assert_eq!(
            policy_tool_for_worker("rag", "backfill_embeddings"),
            "kb.write"
        );
        assert_eq!(policy_tool_for_worker("rag", "delete_doc"), "kb.delete");
        assert_eq!(policy_tool_for_worker("rag", "clear_kb"), "kb.clear");
        assert_eq!(policy_tool_for_worker("rag", "hybrid_search"), "kb.search");
        assert_eq!(
            policy_tool_for_worker("ocr", "submit_page_correction"),
            "ocr.correct_page"
        );
        assert_eq!(policy_tool_for_worker("ocr", "get_ocr_doc"), "ocr.inspect");
        assert_eq!(
            policy_tool_for_worker("ocr", "list_review_queue"),
            "ocr.inspect"
        );
        assert_eq!(
            policy_tool_for_worker("ocr", "plan_pid_tiles"),
            "pid.tile_image"
        );
        assert_eq!(
            policy_tool_for_worker("ocr", "build_pid_tiles"),
            "pid.tile_image"
        );
        assert_eq!(
            policy_tool_for_worker("ocr", "extract_document"),
            "pdf.ocr_page"
        );
    }

    #[test]
    fn inject_worker_args_sets_role_and_profile_models_for_ocr_and_rag() {
        let metal_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../../config/profiles/metal-24gb.yaml");
        let metal = lc_router::load_hardware_profile(&metal_path).unwrap();
        let bindings = WorkerProfileBindings::from_profile(&metal);

        let ocr_args = inject_worker_args(
            "ocr",
            r#"{"user_role":"admin","profile_ocr_model":"spoof","task":"text"}"#,
            Role::Engineer,
            &bindings,
        );
        assert!(ocr_args.starts_with(r#"{"user_role":"engineer","#));
        assert!(ocr_args.contains(r#""profile_ocr_model":"glm-ocr:q8_0""#));
        assert!(ocr_args.contains(r#""profile_vlm_model":"qwen3.5:9b""#));
        assert!(!ocr_args.contains("spoof"));
        assert!(ocr_args.contains(r#""task":"text""#));

        let rag_args = inject_worker_args(
            "rag",
            r#"{"role":"admin","profile_embed_model":"bad","query":"PSV-101"}"#,
            Role::Engineer,
            &bindings,
        );
        assert!(rag_args.starts_with(r#"{"user_role":"engineer","#));
        assert!(rag_args.contains(r#""profile_embed_model":"nomic-embed-text""#));
        assert!(rag_args.contains(r#""profile_embed_base_url":"http://127.0.0.1:11434""#));
        assert!(rag_args.contains(r#""profile_embed_api":"ollama""#));
        assert!(!rag_args.contains("bad"));

        let deliv_args = inject_worker_args(
            "deliverables",
            r#"{"role":"admin","title":"SOP"}"#,
            Role::Engineer,
            &bindings,
        );
        assert!(deliv_args.starts_with(r#"{"user_role":"engineer","#));
        assert!(!deliv_args.contains("admin"));
    }

    #[test]
    fn decision_ask_returns_409_on_workers_run_and_ingest_folder() {
        let (state, eng_tok) = test_state_and_token(Role::Engineer);

        // Mutating RAG action via /api/workers/run without approval -> 409
        let rag_req = make_req(
            "POST",
            "/api/workers/run",
            Some(&eng_tok),
            r#"{"worker":"rag","action":"index_doc","args":{"text":"hello"}}"#,
        );
        let rag_resp = route_request(&state, &rag_req);
        assert_eq!(rag_resp.status, 409);
        assert!(rag_resp.body.contains("\"error\":\"approval_required\""));
        assert!(rag_resp.body.contains("\"tool\":\"kb.write\""));

        // Deliverable creation without approval -> 409
        let deliv_req = make_req(
            "POST",
            "/api/workers/run",
            Some(&eng_tok),
            r#"{"worker":"deliverables","action":"create_docx","args":{}}"#,
        );
        let deliv_resp = route_request(&state, &deliv_req);
        assert_eq!(deliv_resp.status, 409);
        assert!(deliv_resp.body.contains("\"tool\":\"docx.create_from_template\""));

        // OCR correction via /api/workers/run without approval -> 409
        let corr_req = make_req(
            "POST",
            "/api/workers/run",
            Some(&eng_tok),
            r#"{"worker":"ocr","action":"submit_page_correction","args":{"ocr_doc_id":"d1","page_no":1,"text":"ok"}}"#,
        );
        let corr_resp = route_request(&state, &corr_req);
        assert_eq!(corr_resp.status, 409);
        assert!(corr_resp.body.contains("\"tool\":\"ocr.correct_page\""));

        // /api/kb/ingest-folder runs lc_policy::evaluate and returns 409 without approval
        let ingest_req = make_req(
            "POST",
            "/api/kb/ingest-folder",
            Some(&eng_tok),
            r#"{"folder_path":"/tmp/docs"}"#,
        );
        let ingest_resp = route_request(&state, &ingest_req);
        assert_eq!(ingest_resp.status, 409);
        assert!(ingest_resp.body.contains("\"error\":\"approval_required\""));
        assert!(ingest_resp.body.contains("\"tool\":\"kb.write\""));
    }

    #[test]
    fn ocr_telemetry_extracted_for_audit() {
        let resp = r#"{"status":"ok","result":{"engine":"qwen3.5:9b","quality":0.87,"escalated":true,"retries":2,"latency_ms":412}}"#;
        let tel = format_ocr_telemetry_fields(resp);
        assert!(tel.contains(r#""engine":"qwen3.5:9b""#));
        assert!(tel.contains(r#""quality":0.87"#));
        assert!(tel.contains(r#""escalated":true"#));
        assert!(tel.contains(r#""retries":2"#));
        assert!(tel.contains(r#""latency_ms":412"#));
    }

    #[test]
    fn parse_http_request_rejects_body_above_70_mib_with_413_status() {
        let oversized = MAX_HTTP_BODY_BYTES + 1;
        let raw = format!(
            "POST /api/ocr/jobs HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: {oversized}\r\n\r\n"
        );
        let mut cursor = std::io::Cursor::new(raw.into_bytes());
        let err = parse_http_request(&mut cursor).expect_err("must reject >70 MiB body");
        assert_eq!(http_error_status(&err), 413);
    }

    #[test]
    fn ocr_routes_rbac_and_validation() {
        let (state, rev_tok) = test_state_and_token(Role::Reviewer);
        let secret = b"test-secret-for-kb-routes-unit-tests".to_vec();
        let eng_tok = issue_jwt(
            &JwtClaims::new("eng", Role::Engineer, current_unix_s() + 3600),
            &secret,
        )
        .unwrap();

        // Unauthenticated -> 401
        assert_eq!(
            route_request(&state, &make_req("POST", "/api/ocr/jobs", None, "{}")).status,
            401
        );
        assert_eq!(
            route_request(&state, &make_req("GET", "/api/ocr/jobs/j1", None, "")).status,
            401
        );

        // Reviewer blocked on mutations (403)
        assert_eq!(
            route_request(
                &state,
                &make_req(
                    "POST",
                    "/api/ocr/jobs",
                    Some(&rev_tok),
                    r#"{"image_b64":"aGVsbG8="}"#
                )
            )
            .status,
            403
        );
        assert_eq!(
            route_request(
                &state,
                &make_req(
                    "POST",
                    "/api/ocr/docs/d1/pages/1/correct",
                    Some(&rev_tok),
                    r#"{"text":"fixed"}"#
                )
            )
            .status,
            403
        );
        assert_eq!(
            route_request(
                &state,
                &make_req("POST", "/api/ocr/docs/d1/index", Some(&rev_tok), "{}")
            )
            .status,
            403
        );

        // Engineer missing payload -> 400; missing job -> 404; invalid page_no -> 400
        assert_eq!(
            route_request(
                &state,
                &make_req("POST", "/api/ocr/jobs", Some(&eng_tok), "{}")
            )
            .status,
            400
        );
        assert_eq!(
            route_request(
                &state,
                &make_req("GET", "/api/ocr/jobs/nonexistent", Some(&eng_tok), "")
            )
            .status,
            404
        );
        assert_eq!(
            route_request(
                &state,
                &make_req(
                    "POST",
                    "/api/ocr/docs/d1/pages/0/correct",
                    Some(&eng_tok),
                    r#"{"text":"fixed"}"#
                )
            )
            .status,
            400
        );

        // Single-active-heavy slot returns 409 when busy
        state
            .lock()
            .unwrap()
            .ocr_heavy_in_flight
            .store(true, Ordering::SeqCst);
        let busy_resp = route_request(
            &state,
            &make_req(
                "POST",
                "/api/ocr/jobs",
                Some(&eng_tok),
                r#"{"image_b64":"aGVsbG8="}"#,
            ),
        );
        assert_eq!(busy_resp.status, 409);
        assert!(busy_resp.body.contains("\"error\":\"heavy_model_busy\""));
        state
            .lock()
            .unwrap()
            .ocr_heavy_in_flight
            .store(false, Ordering::SeqCst);
    }

    #[test]
    fn ocr_create_job_returns_202_and_releases_heavy_slot() {
        let (state, eng_tok) = test_state_and_token(Role::Engineer);
        let create_resp = route_request(
            &state,
            &make_req(
                "POST",
                "/api/ocr/jobs",
                Some(&eng_tok),
                r#"{"filename":"bad.png","image_b64":"aGVsbG8="}"#,
            ),
        );
        assert_eq!(create_resp.status, 202, "unexpected response: {}", create_resp.body);
        assert!(create_resp.body.contains("\"status\":\"queued\""));
        let job_id = extract_json_string(&create_resp.body, "job_id").expect("job_id present");

        // Poll until job exits queued/running (bad magic bytes fail fast in Python).
        let deadline = Instant::now() + Duration::from_secs(10);
        let mut final_body = String::new();
        while Instant::now() < deadline {
            let poll = route_request(
                &state,
                &make_req("GET", &format!("/api/ocr/jobs/{job_id}"), Some(&eng_tok), ""),
            );
            assert_eq!(poll.status, 200);
            final_body = poll.body;
            let st = extract_json_string(&final_body, "status").unwrap_or_default();
            if !matches!(st.as_str(), "queued" | "running") {
                break;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        let st = extract_json_string(&final_body, "status").unwrap_or_default();
        assert!(
            !matches!(st.as_str(), "queued" | "running"),
            "OCR job did not complete in time: {final_body}"
        );
        assert!(
            !state.lock().unwrap().ocr_heavy_in_flight.load(Ordering::SeqCst),
            "heavy slot must be released after job completes"
        );
    }

    #[test]
    fn worker_subprocess_timeout_kills_slow_child() {
        let rpc = r#"{"trace_id":"t-timeout","task_id":"k-timeout","worker":"sandbox","action":"run_code","args":{"code":"import time\ntime.sleep(5)"}}"#;
        let t0 = Instant::now();
        let err = spawn_python_worker_command_with_options(
            rpc,
            Duration::from_millis(250),
            MAX_WORKER_STDOUT_BYTES,
            None,
        )
        .expect_err("slow python worker must time out");
        assert!(err.contains("timed out"), "unexpected error: {err}");
        assert!(
            t0.elapsed() < Duration::from_secs(3),
            "timeout should kill child promptly, took {:?}",
            t0.elapsed()
        );
    }
}
