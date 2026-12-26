//! Bounded autonomous multi-step agent tool loop (`POST /api/agent/run`).
//!
//! Reuses `lc-agent::AgentLoopGuard`, `lc-policy::evaluate`, and the isolated
//! Python `backend.worker_runner` JSON-RPC bridge with zero external crates.

use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use lc_agent::AgentLoopGuard;
use lc_core::{escape_json, TraceContext};
use lc_policy::{Decision, PermissionMode, Role, ToolRequest};
use lc_router::{classify_role, TaskHints};

use crate::auth::{extract_json_string, extract_json_string_array, extract_json_u64, role_to_str};
use crate::routes::{
    allowed_loopback_origin, current_unix_ms, current_unix_s, format_iso8601_utc,
    is_live_llm_enabled, require_auth, resolve_repo_root, write_sse_chunk, HttpRequest,
    HttpResponse,
};
use crate::workspace;
use crate::{
    effective_num_ctx, format_memory_system_prefix, ollama_keep_alive, sanitize_id, AppState,
    ChatMessage,
};

const MAX_AGENT_TURNS: u32 = 6;

const AGENT_SYSTEM_PROMPT: &str = "\
You are LocalCodex, a sovereign on-premise AI agent running locally.\n\
You may call ONE local tool per turn by replying ONLY with a JSON object:\n\
{\"tool\": \"sandbox.run\", \"args\": {\"code\": \"print(12 * 12)\"}}\n\
Available tools:\n\
- sandbox.run: Execute isolated Python math/logic. args: {\"code\": \"<python>\"}\n\
- sandbox.check: Check Python code safety. args: {\"code\": \"<python>\"}\n\
- deliverable.docx: Create a sealed Word approval note. args: {\"title\": \"...\", \"summary\": \"...\", \"findings\": [{\"title\": \"Finding 1\", \"detail\": \"...\"}], \"recommendation\": \"...\"}\n\
- ocr.validate: Validate file header magic bytes. args: {\"filename\": \"...\", \"size_bytes\": 1024}\n\
- kb.search: Search the local company knowledge base (manuals, SOPs, inspection reports, P&IDs) with hybrid BM25+vector RRF. args: {\"query\": \"<search terms>\", \"top_k\": 5} (omit \"department\" unless the user explicitly asks to filter by a department)\n\
- kb.get_doc: Fetch exact chunk content & citation metadata for a document chunk. args: {\"document_id\": \"<doc id>\", \"chunk_id\": \"<chunk id>\"}\n\
When you have the final answer for the user, reply in plain Markdown (do NOT output a tool JSON object).";

/// Parsed tool invocation emitted by the local model.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedToolCall {
    pub tool: String,
    pub args_json: String,
}

/// Extracts a single `{"tool":"...","args":{...}}` call from model output (raw or fenced).
pub fn parse_tool_call(text: &str) -> Option<ParsedToolCall> {
    let candidate = if let Some(start) = text.find("```json") {
        let after = &text[start + "```json".len()..];
        after.split("```").next().unwrap_or(after).trim()
    } else if let Some(start) = text.find("```") {
        let after = &text[start + "```".len()..];
        after.split("```").next().unwrap_or(after).trim()
    } else {
        text.trim()
    };

    if !candidate.starts_with('{') || !candidate.ends_with('}') {
        return None;
    }
    let tool = extract_json_string(candidate, "tool")?;
    let args_json = extract_raw_object(candidate, "args").unwrap_or_else(|| "{}".to_string());
    Some(ParsedToolCall { tool, args_json })
}

fn extract_raw_object(json: &str, key: &str) -> Option<String> {
    let needle = format!("\"{key}\"");
    let pos = json.find(&needle)?;
    let after = json[pos + needle.len()..].trim_start();
    let after_colon = after.strip_prefix(':')?.trim_start();
    if !after_colon.starts_with('{') {
        return None;
    }
    let mut depth = 0usize;
    let mut in_str = false;
    let mut escaped = false;
    for (idx, ch) in after_colon.char_indices() {
        if in_str {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_str = false;
            }
            continue;
        }
        match ch {
            '"' => in_str = true,
            '{' => depth += 1,
            '}' => {
                depth -= 1;
                if depth == 0 {
                    return Some(after_colon[..=idx].to_string());
                }
            }
            _ => {}
        }
    }
    None
}

fn extract_raw_array(json: &str, key: &str) -> Option<String> {
    let needle = format!("\"{key}\"");
    let pos = json.find(&needle)?;
    let after = json[pos + needle.len()..].trim_start();
    let after_colon = after.strip_prefix(':')?.trim_start();
    if !after_colon.starts_with('[') {
        return None;
    }
    let mut depth = 0usize;
    let mut in_str = false;
    let mut escaped = false;
    for (idx, ch) in after_colon.char_indices() {
        if in_str {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_str = false;
            }
            continue;
        }
        match ch {
            '"' => in_str = true,
            '[' => depth += 1,
            ']' => {
                depth -= 1;
                if depth == 0 {
                    return Some(after_colon[..=idx].to_string());
                }
            }
            _ => {}
        }
    }
    None
}

fn count_json_array_items(array_json: &str) -> usize {
    let trimmed = array_json.trim();
    let Some(inner) = trimmed.strip_prefix('[').and_then(|s| s.strip_suffix(']')) else {
        return 0;
    };
    if inner.trim().is_empty() {
        return 0;
    }
    let mut count = 1usize;
    let mut depth = 0usize;
    let mut in_str = false;
    let mut escaped = false;
    for ch in inner.chars() {
        if in_str {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_str = false;
            }
            continue;
        }
        match ch {
            '"' => in_str = true,
            '{' | '[' => depth += 1,
            '}' | ']' => depth = depth.saturating_sub(1),
            ',' if depth == 0 => count += 1,
            _ => {}
        }
    }
    count
}

/// Rebuilds RAG tool arguments from an explicit allowlist with the server-verified
/// `user_role` always placed FIRST so LLM-supplied keys cannot spoof RBAC.
pub(crate) fn build_sanitized_rag_args(
    tool: &str,
    raw_args_json: &str,
    user_role: Role,
) -> Option<(&'static str, String)> {
    let role = role_to_str(user_role);
    match tool {
        "kb.search" => {
            let query = extract_json_string(raw_args_json, "query").unwrap_or_default();
            let top_k = extract_json_u64(raw_args_json, "top_k")
                .unwrap_or(5)
                .clamp(1, 12);
            let mut parts = vec![
                format!("\"user_role\":\"{}\"", escape_json(role)),
                format!("\"query\":\"{}\"", escape_json(&query)),
                format!("\"top_k\":{top_k}"),
            ];
            if let Some(dept) = extract_json_string(raw_args_json, "department")
                .filter(|d| !d.trim().is_empty())
            {
                parts.push(format!("\"department\":\"{}\"", escape_json(&dept)));
            }
            let doc_ids = extract_json_string_array(raw_args_json, "document_ids");
            if !doc_ids.is_empty() {
                let encoded: Vec<String> = doc_ids
                    .iter()
                    .map(|id| format!("\"{}\"", escape_json(id)))
                    .collect();
                parts.push(format!("\"document_ids\":[{}]", encoded.join(",")));
            }
            Some(("hybrid_search", format!("{{{}}}", parts.join(","))))
        }
        "kb.get_doc" => {
            let document_id = extract_json_string(raw_args_json, "document_id")
                .or_else(|| extract_json_string(raw_args_json, "doc_id"))
                .unwrap_or_default();
            let chunk_id = extract_json_string(raw_args_json, "chunk_id").unwrap_or_default();
            let json = format!(
                "{{\"user_role\":\"{}\",\"document_id\":\"{}\",\"chunk_id\":\"{}\"}}",
                escape_json(role),
                escape_json(&document_id),
                escape_json(&chunk_id)
            );
            Some(("get_chunk", json))
        }
        _ => None,
    }
}

fn is_workspace_tool(tool: &str) -> bool {
    matches!(tool, "fs.list" | "fs.read" | "fs.search" | "fs.write" | "fs.edit")
}

fn execute_workspace_tool(
    state: &Arc<Mutex<AppState>>,
    root: &PathBuf,
    trace_id: &str,
    task_id: &str,
    tool: &str,
    args_json: &str,
    now_ms: u64,
) -> (bool, String, Option<String>) {
    match tool {
        "fs.list" => {
            let dir = extract_json_string(args_json, "dir").unwrap_or_default();
            let depth = extract_json_u64(args_json, "depth")
                .map(|n| n as usize)
                .unwrap_or(workspace::DEFAULT_TREE_DEPTH);
            let max_entries = extract_json_u64(args_json, "max_entries")
                .map(|n| n as usize)
                .unwrap_or(workspace::DEFAULT_TREE_MAX_ENTRIES);
            match workspace::list_tree(root, &dir, depth, max_entries) {
                Ok(entries) => {
                    let items: Vec<String> = entries
                        .iter()
                        .map(|e| {
                            format!(
                                "{{\"name\":\"{}\",\"path\":\"{}\",\"kind\":\"{}\",\"size_bytes\":{}}}",
                                escape_json(&e.name),
                                escape_json(&e.path),
                                e.kind,
                                e.size_bytes
                            )
                        })
                        .collect();
                    (true, format!("{{\"entries\":[{}]}}", items.join(",")), None)
                }
                Err(e) => (false, format!("{{\"error\":\"{}\"}}", escape_json(&e.to_string())), None),
            }
        }
        "fs.read" => {
            let path = extract_json_string(args_json, "path").unwrap_or_default();
            match workspace::read_file_text(root, &path) {
                Ok(res) => (
                    true,
                    format!(
                        "{{\"path\":\"{}\",\"language\":\"{}\",\"size_bytes\":{},\"truncated\":{},\"content\":\"{}\"}}",
                        escape_json(&res.path),
                        res.language,
                        res.size_bytes,
                        res.truncated,
                        escape_json(&res.content)
                    ),
                    None,
                ),
                Err(e) => (false, format!("{{\"error\":\"{}\"}}", escape_json(&e.to_string())), None),
            }
        }
        "fs.search" => {
            let query = extract_json_string(args_json, "query").unwrap_or_default();
            let dir = extract_json_string(args_json, "path").unwrap_or_default();
            let max_results = extract_json_u64(args_json, "max_results")
                .map(|n| n as usize)
                .unwrap_or(workspace::DEFAULT_SEARCH_MAX_RESULTS);
            match workspace::search_text(root, &query, &dir, max_results) {
                Ok(matches) => {
                    let items: Vec<String> = matches
                        .iter()
                        .map(|m| {
                            format!(
                                "{{\"path\":\"{}\",\"line\":{},\"text\":\"{}\"}}",
                                escape_json(&m.path),
                                m.line,
                                escape_json(&m.text)
                            )
                        })
                        .collect();
                    (true, format!("{{\"matches\":[{}]}}", items.join(",")), None)
                }
                Err(e) => (false, format!("{{\"error\":\"{}\"}}", escape_json(&e.to_string())), None),
            }
        }
        "fs.write" => {
            let path = extract_json_string(args_json, "path").unwrap_or_default();
            let content = match extract_json_string(args_json, "content") {
                Some(c) => c,
                None => return (false, "{\"error\":\"missing 'content'\"}".into(), None),
            };
            let mut guard = match state.lock() {
                Ok(g) => g,
                Err(_) => return (false, "{\"error\":\"state lock error\"}".into(), None),
            };
            match workspace::write_file_with_backup(root, &mut guard.workspace_backups, &path, &content, now_ms) {
                Ok(res) => {
                    let ctx = TraceContext::new(trace_id, task_id);
                    guard.append_audit(
                        &ctx,
                        now_ms,
                        "agent_workspace_write",
                        format!(
                            "{{\"tool\":\"fs.write\",\"path\":\"{}\",\"size_bytes\":{}}}",
                            escape_json(&res.path),
                            res.size_bytes
                        ),
                    );
                    let p = res.path.clone();
                    (
                        true,
                        format!(
                            "{{\"path\":\"{}\",\"size_bytes\":{},\"backed_up\":{}}}",
                            escape_json(&res.path),
                            res.size_bytes,
                            res.backed_up
                        ),
                        Some(p),
                    )
                }
                Err(e) => (false, format!("{{\"error\":\"{}\"}}", escape_json(&e.to_string())), None),
            }
        }
        "fs.edit" => {
            let path = extract_json_string(args_json, "path").unwrap_or_default();
            let target = match extract_json_string(args_json, "target") {
                Some(t) => t,
                None => return (false, "{\"error\":\"missing 'target'\"}".into(), None),
            };
            let replacement = match extract_json_string(args_json, "replacement") {
                Some(r) => r,
                None => return (false, "{\"error\":\"missing 'replacement'\"}".into(), None),
            };
            let mut guard = match state.lock() {
                Ok(g) => g,
                Err(_) => return (false, "{\"error\":\"state lock error\"}".into(), None),
            };
            match workspace::edit_file_with_backup(root, &mut guard.workspace_backups, &path, &target, &replacement, now_ms) {
                Ok(res) => {
                    let ctx = TraceContext::new(trace_id, task_id);
                    guard.append_audit(
                        &ctx,
                        now_ms,
                        "agent_workspace_edit",
                        format!(
                            "{{\"tool\":\"fs.edit\",\"path\":\"{}\",\"size_bytes\":{}}}",
                            escape_json(&res.path),
                            res.size_bytes
                        ),
                    );
                    let p = res.path.clone();
                    (
                        true,
                        format!(
                            "{{\"path\":\"{}\",\"size_bytes\":{},\"backed_up\":{}}}",
                            escape_json(&res.path),
                            res.size_bytes,
                            res.backed_up
                        ),
                        Some(p),
                    )
                }
                Err(e) => (false, format!("{{\"error\":\"{}\"}}", escape_json(&e.to_string())), None),
            }
        }
        _ => (
            false,
            format!("{{\"error\":\"unsupported workspace tool '{}'\"}}", escape_json(tool)),
            None,
        ),
    }
}

fn map_tool_to_worker(
    tool: &str,
    args_json: &str,
    task_id: &str,
    user_role: Role,
) -> Option<(&'static str, &'static str, String)> {
    if let Some((action, sanitized)) = build_sanitized_rag_args(tool, args_json, user_role) {
        return Some(("rag", action, sanitized));
    }
    match tool {
        "sandbox.run" => Some(("sandbox", "run_calc", args_json.to_string())),
        "sandbox.check" => Some(("sandbox", "check_safety", args_json.to_string())),
        "ocr.validate" => Some(("ocr", "validate_magic", args_json.to_string())),
        "deliverable.docx" => {
            let trimmed = args_json.trim();
            let with_path = if trimmed.contains("\"output_path\"") {
                trimmed.to_string()
            } else if let Some(inner) = trimmed.strip_prefix('{') {
                format!(
                    "{{\"output_path\":\"artifacts/{task_id}-approval-note.docx\",{inner}"
                )
            } else {
                format!("{{\"output_path\":\"artifacts/{task_id}-approval-note.docx\"}}")
            };
            Some(("deliverables", "create_approval_note", with_path))
        }
        _ => None,
    }
}

fn run_python_worker(
    trace_id: &str,
    task_id: &str,
    worker: &str,
    action: &str,
    args_json: &str,
) -> (bool, String, Option<String>) {
    let rpc = format!(
        "{{\"trace_id\":\"{}\",\"task_id\":\"{}\",\"worker\":\"{}\",\"action\":\"{}\",\"args\":{args_json}}}",
        escape_json(trace_id),
        escape_json(task_id),
        escape_json(worker),
        escape_json(action)
    );
    let mut spawn_result = None;
    let mut last_err = None;
    for bin in ["python3", "python"] {
        let mut cmd = Command::new(bin);
        cmd.args(["-m", "backend.worker_runner"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(root) = resolve_repo_root() {
            cmd.current_dir(root);
        }
        match cmd.spawn() {
            Ok(c) => {
                spawn_result = Some(c);
                break;
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                last_err = Some(e);
                continue;
            }
            Err(e) => {
                return (
                    false,
                    format!("{{\"error\":\"spawn failed: {}\"}}", escape_json(&e.to_string())),
                    None,
                );
            }
        }
    }
    let mut child = match spawn_result {
        Some(c) => c,
        None => {
            let msg = last_err
                .map(|e| e.to_string())
                .unwrap_or_else(|| "python3/python not found".to_string());
            return (
                false,
                format!("{{\"error\":\"spawn failed: {}\"}}", escape_json(&msg)),
                None,
            );
        }
    };
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(rpc.as_bytes());
    }
    let output = match child.wait_with_output() {
        Ok(o) => o,
        Err(e) => return (false, format!("{{\"error\":\"wait failed: {}\"}}", escape_json(&e.to_string())), None),
    };
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let ok = extract_json_string(&stdout, "status").as_deref() == Some("ok");
    let artifact_path = extract_json_string(&stdout, "artifact_path");
    let body = if stdout.is_empty() {
        format!(
            "{{\"error\":\"{}\"}}",
            escape_json(&String::from_utf8_lossy(&output.stderr))
        )
    } else {
        stdout
    };
    (ok, body, artifact_path)
}

fn call_ollama_chat(
    model_id: &str,
    messages: &[ChatMessage],
    num_ctx: u32,
    think: bool,
) -> Result<String, String> {
    let base_url = std::env::var("LC_OLLAMA_BASE_URL")
        .unwrap_or_else(|_| "http://127.0.0.1:11434".to_string());
    let host_port = base_url
        .strip_prefix("http://")
        .ok_or_else(|| "Ollama URL must use loopback http://".to_string())?
        .split('/')
        .next()
        .unwrap_or("127.0.0.1:11434");
    let host = host_port.split(':').next().unwrap_or("");
    if !matches!(host, "127.0.0.1" | "localhost") {
        return Err(format!("Blocked non-loopback Ollama host: {host}"));
    }

    let msg_json: Vec<String> = messages
        .iter()
        .map(|m| {
            format!(
                "{{\"role\":\"{}\",\"content\":\"{}\"}}",
                escape_json(&m.role),
                escape_json(&m.content)
            )
        })
        .collect();
    let keep_alive = ollama_keep_alive();
    let payload = format!(
        "{{\"model\":\"{}\",\"messages\":[{}],\"stream\":false,\"think\":{think},\"keep_alive\":\"{}\",\"options\":{{\"num_predict\":2048,\"num_ctx\":{num_ctx},\"temperature\":0.2}}}}",
        escape_json(model_id),
        msg_json.join(","),
        escape_json(&keep_alive)
    );
    let http_req = format!(
        "POST /api/chat HTTP/1.1\r\nHost: {host_port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
        payload.len()
    );

    let mut stream = TcpStream::connect(host_port)
        .map_err(|e| format!("failed connecting to Ollama at {host_port}: {e}"))?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(180)));
    stream
        .write_all(http_req.as_bytes())
        .map_err(|e| format!("failed writing Ollama request: {e}"))?;
    let _ = stream.flush();

    let mut raw = String::new();
    stream
        .read_to_string(&mut raw)
        .map_err(|e| format!("failed reading Ollama response: {e}"))?;
    let (_head, body) = raw
        .split_once("\r\n\r\n")
        .ok_or_else(|| "malformed Ollama HTTP response".to_string())?;
    extract_json_string(body, "content")
        .ok_or_else(|| format!("missing content in Ollama reply: {}", &body[..body.len().min(200)]))
}

/// Executes a bounded multi-step tool loop over SSE (`POST /api/agent/run`).
pub fn handle_agent_run(state: &Arc<Mutex<AppState>>, req: &HttpRequest, out: &mut impl Write) {
    let cors_origin = allowed_loopback_origin(req);
    let now_s = current_unix_s();
    let now_ms = current_unix_ms();

    let (
        task_id,
        trace_id,
        model_id,
        role_str,
        num_ctx,
        think,
        cancel_flag,
        user_role,
        prompt,
        mode,
        conversation_id,
        compacted_history,
        updated_summary,
        pinned_system,
        pinned_facts_count,
        mem_report,
        workspace_root,
    ) = {
        let mut guard = match state.lock() {
            Ok(g) => g,
            Err(_) => {
                let resp = HttpResponse::error_json(500, "internal state lock error")
                    .with_cors_origin(cors_origin);
                let _ = out.write_all(&resp.to_http_bytes());
                return;
            }
        };
        let claims = match require_auth(&guard, req, now_s) {
            Ok(c) => c,
            Err(resp) => {
                let _ = out.write_all(&resp.with_cors_origin(cors_origin).to_http_bytes());
                return;
            }
        };
        if claims.role == Role::Reviewer {
            let resp = HttpResponse::error_json(403, "reviewer role cannot run agent tasks")
                .with_cors_origin(cors_origin);
            let _ = out.write_all(&resp.to_http_bytes());
            return;
        }
        let prompt = match extract_json_string(&req.body, "prompt") {
            Some(p) if !p.trim().is_empty() => p,
            _ => {
                let resp = HttpResponse::error_json(400, "missing or empty 'prompt'")
                    .with_cors_origin(cors_origin);
                let _ = out.write_all(&resp.to_http_bytes());
                return;
            }
        };
        let conversation_id = match extract_json_string(&req.body, "conversation_id")
            .filter(|s| !s.trim().is_empty())
        {
            Some(raw_id) => match sanitize_id(raw_id.trim()) {
                Ok(safe) => safe,
                Err(e) => {
                    let resp = HttpResponse::error_json(400, &e.to_string())
                        .with_cors_origin(cors_origin);
                    let _ = out.write_all(&resp.to_http_bytes());
                    return;
                }
            },
            None => format!("agent-conv-{}", guard.next_task_seq),
        };
        let mode_str = extract_json_string(&req.body, "mode").unwrap_or_else(|| "sandbox_auto".into());
        let mode = match mode_str.as_str() {
            "plan" => PermissionMode::Plan,
            "request_review" => PermissionMode::RequestReview,
            _ => PermissionMode::SandboxAuto,
        };
        let hints = TaskHints {
            prompt: prompt.clone(),
            has_image_or_pdf: false,
            is_compaction_or_summary: false,
            is_indexing: false,
        };
        let model_role = classify_role(&hints);
        let plan = match guard.router.select(model_role) {
            Ok(p) => p,
            Err(e) => {
                let resp = HttpResponse::error_json(500, &e.to_string())
                    .with_cors_origin(cors_origin);
                let _ = out.write_all(&resp.to_http_bytes());
                return;
            }
        };
        let seq = guard.next_task_seq;
        guard.next_task_seq += 1;
        let task_id = format!("agent-{seq}");
        let trace_id = format!("tr-agent-{seq}");
        let num_ctx = effective_num_ctx(plan.context_limit, &guard.router.profile().profile_id);
        let think = plan.think.unwrap_or(false);
        let cancel_flag = guard.register_cancel_flag(&task_id);

        let (compacted_history, updated_summary, pinned_system, mem_report) =
            guard.build_context_for_prompt(&conversation_id, &prompt, 6);
        let pinned_facts_count = guard.memory_facts.len();
        let workspace_root = guard.workspace_root.clone();

        let ctx = TraceContext::new(&trace_id, &task_id);
        guard.append_audit(
            &ctx,
            now_ms,
            "agent_started",
            format!(
                "{{\"actor\":\"{}\",\"role\":\"{}\",\"model\":\"{}\",\"mode\":\"{}\",\"conversation_id\":\"{}\"}}",
                escape_json(&claims.sub),
                role_to_str(claims.role),
                escape_json(&plan.model_id),
                escape_json(&mode_str),
                escape_json(&conversation_id)
            ),
        );
        (
            task_id,
            trace_id,
            plan.model_id,
            model_role.as_str().to_string(),
            num_ctx,
            think,
            cancel_flag,
            claims.role,
            prompt,
            mode,
            conversation_id,
            compacted_history,
            updated_summary,
            pinned_system,
            pinned_facts_count,
            mem_report,
            workspace_root,
        )
    };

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
    let _ = write_sse_chunk(
        out,
        &trace_id,
        &task_id,
        &ts,
        "model_selected",
        &format!(
            "{{\"role\":\"{}\",\"model\":\"{}\",\"agent_mode\":true,\"conversation_id\":\"{}\"}}",
            escape_json(&role_str),
            escape_json(&model_id),
            escape_json(&conversation_id)
        ),
    );
    let _ = write_sse_chunk(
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
    );

    let mut base_prompt = AGENT_SYSTEM_PROMPT.to_string();
    if let Some(ref ws_root) = workspace_root {
        base_prompt.push_str(&format!(
            "\n\nActive workspace folder: {}\n\
Workspace tools (strictly jailed to this folder; writes/edits auto-apply with backup):\n\
- fs.list: List files/dirs. args: {{\"dir\": \"\", \"depth\": 2}}\n\
- fs.read: Read UTF-8 text file. args: {{\"path\": \"src/main.rs\"}}\n\
- fs.search: Case-insensitive text search. args: {{\"query\": \"...\", \"path\": \"\"}}\n\
- fs.write: Create or overwrite file (auto-backed up). args: {{\"path\": \"...\", \"content\": \"...\"}}\n\
- fs.edit: Replace exact text in existing file (auto-backed up). args: {{\"path\": \"...\", \"target\": \"...\", \"replacement\": \"...\"}}",
            workspace::display_path(ws_root)
        ));
    }
    let system_prompt = match format_memory_system_prefix(pinned_system.as_deref(), &updated_summary) {
        Some(prefix) => format!("{base_prompt}\n\n{prefix}"),
        None => base_prompt,
    };
    let mut messages = vec![ChatMessage {
        role: "system".into(),
        content: system_prompt,
    }];
    messages.extend(compacted_history);
    messages.push(ChatMessage {
        role: "user".into(),
        content: prompt.clone(),
    });
    let mut guard_loop = AgentLoopGuard::new(MAX_AGENT_TURNS);
    let mut created_artifacts: Vec<PathBuf> = Vec::new();
    let mut tool_calls_count: usize = 0;
    let mut final_reply = String::new();
    let mut cancelled = false;

    if !is_live_llm_enabled() {
        final_reply = format!("[dry-run agent model={model_id}] {prompt}");
        let _ = write_sse_chunk(
            out,
            &trace_id,
            &task_id,
            &ts,
            "token_delta",
            &format!("{{\"delta\":\"{}\"}}", escape_json(&final_reply)),
        );
    } else {
        for turn in 1..=MAX_AGENT_TURNS {
            if cancel_flag.load(Ordering::Relaxed) {
                cancelled = true;
                break;
            }
            if guard_loop.next_turn().is_err() {
                break;
            }
            let _ = write_sse_chunk(
                out,
                &trace_id,
                &task_id,
                &ts,
                "agent_step",
                &format!("{{\"turn\":{turn},\"max_turns\":{MAX_AGENT_TURNS}}}"),
            );
            if let Ok(mut st) = state.lock() {
                st.egress.record_local_allowed();
            }

            let reply = match call_ollama_chat(&model_id, &messages, num_ctx, think) {
                Ok(r) => r,
                Err(e) => {
                    let _ = write_sse_chunk(
                        out,
                        &trace_id,
                        &task_id,
                        &ts,
                        "model_error",
                        &format!("{{\"error\":\"{}\"}}", escape_json(&e)),
                    );
                    break;
                }
            };

            if let Some(call) = parse_tool_call(&reply) {
                let sanitized_rag = build_sanitized_rag_args(&call.tool, &call.args_json, user_role);
                let emitted_args_json = sanitized_rag
                    .as_ref()
                    .map(|(_, json)| json.as_str())
                    .unwrap_or(&call.args_json);
                tool_calls_count += 1;
                let _ = write_sse_chunk(
                    out,
                    &trace_id,
                    &task_id,
                    &ts,
                    "tool_call",
                    &format!(
                        "{{\"turn\":{turn},\"tool\":\"{}\",\"args\":{emitted_args_json}}}",
                        escape_json(&call.tool)
                    ),
                );

                let start = Instant::now();
                let (ok, result_json, artifact_path, is_ws_file) = if is_workspace_tool(&call.tool) {
                    let Some(ref ws_root) = workspace_root else {
                        let err = "{\"error\":\"no workspace folder selected\"}".to_string();
                        let _ = write_sse_chunk(
                            out,
                            &trace_id,
                            &task_id,
                            &ts,
                            "tool_result",
                            &format!(
                                "{{\"tool\":\"{}\",\"ok\":false,\"duration_ms\":0,\"result\":{err}}}",
                                escape_json(&call.tool)
                            ),
                        );
                        messages.push(ChatMessage { role: "assistant".into(), content: reply });
                        messages.push(ChatMessage { role: "user".into(), content: format!("Tool error: {err}") });
                        continue;
                    };
                    let (ok, res, written_rel) = execute_workspace_tool(
                        state,
                        ws_root,
                        &trace_id,
                        &task_id,
                        &call.tool,
                        &call.args_json,
                        current_unix_ms(),
                    );
                    (ok, res, written_rel, true)
                } else {
                    let policy_tool = match call.tool.as_str() {
                        "sandbox.run" | "sandbox.check" => "sandbox.run",
                        "deliverable.docx" => "deliverable.create",
                        "ocr.validate" => "ocr.read",
                        "kb.search" | "kb.get_doc" => "kb.search",
                        _ => "unknown.tool",
                    };
                    let outcome = lc_policy::evaluate(user_role, mode, &ToolRequest::new(policy_tool, &call.tool));
                    if outcome.decision == Decision::Deny {
                        let err = format!("{{\"error\":\"policy denied: {}\"}}", escape_json(outcome.reason));
                        let _ = write_sse_chunk(
                            out,
                            &trace_id,
                            &task_id,
                            &ts,
                            "tool_result",
                            &format!(
                                "{{\"tool\":\"{}\",\"ok\":false,\"result\":{err}}}",
                                escape_json(&call.tool)
                            ),
                        );
                        messages.push(ChatMessage { role: "assistant".into(), content: reply });
                        messages.push(ChatMessage { role: "user".into(), content: format!("Tool error: {err}") });
                        continue;
                    }
                    let (ok, res, ap) =
                        match map_tool_to_worker(&call.tool, &call.args_json, &task_id, user_role) {
                            Some((worker, action, args_json)) => {
                                run_python_worker(&trace_id, &task_id, worker, action, &args_json)
                            }
                            None => (
                                false,
                                format!("{{\"error\":\"unsupported tool '{}'\"}}", escape_json(&call.tool)),
                                None,
                            ),
                        };
                    (ok, res, ap, false)
                };
                let duration_ms = start.elapsed().as_millis();

                if let Some(ap) = &artifact_path {
                    if !is_ws_file {
                        let full = resolve_repo_root()
                            .unwrap_or_else(|| PathBuf::from("."))
                            .join(ap);
                        created_artifacts.push(full);
                    }
                    let _ = write_sse_chunk(
                        out,
                        &trace_id,
                        &task_id,
                        &ts,
                        "file_written",
                        &format!("{{\"path\":\"{}\"}}", escape_json(ap)),
                    );
                }

                let _ = write_sse_chunk(
                    out,
                    &trace_id,
                    &task_id,
                    &ts,
                    "tool_result",
                    &format!(
                        "{{\"tool\":\"{}\",\"ok\":{ok},\"duration_ms\":{duration_ms},\"result\":{result_json}}}",
                        escape_json(&call.tool)
                    ),
                );

                if call.tool == "kb.search" && ok {
                    if let Some(hits_json) = extract_raw_array(&result_json, "hits") {
                        let count = count_json_array_items(&hits_json);
                        let _ = write_sse_chunk(
                            out,
                            &trace_id,
                            &task_id,
                            &ts,
                            "kb_citations",
                            &format!(
                                "{{\"citations\":{hits_json},\"count\":{count},\"search_mode\":\"agent_tool\",\"use_kb\":true}}"
                            ),
                        );
                    }
                }

                if ok {
                    guard_loop.record_success();
                } else if guard_loop.record_error(&call.tool).is_err() {
                    let _ = write_sse_chunk(
                        out,
                        &trace_id,
                        &task_id,
                        &ts,
                        "model_error",
                        "{\"error\":\"circuit breaker tripped after repeated tool errors\"}",
                    );
                    break;
                }

                messages.push(ChatMessage { role: "assistant".into(), content: reply });
                messages.push(ChatMessage {
                    role: "user".into(),
                    content: format!("Tool `{}` result: {result_json}\nNow continue or provide the final answer to the user in plain Markdown.", call.tool),
                });
            } else {
                final_reply = reply;
                let _ = write_sse_chunk(
                    out,
                    &trace_id,
                    &task_id,
                    &ts,
                    "token_delta",
                    &format!("{{\"delta\":\"{}\"}}", escape_json(&final_reply)),
                );
                break;
            }
        }
    }

    if let Ok(mut st) = state.lock() {
        st.remove_cancel_flag(&task_id);
        st.cancelled_tasks.remove(&task_id);
        if !created_artifacts.is_empty() {
            st.undo_paths.insert(task_id.clone(), created_artifacts);
        }
        if !final_reply.is_empty() && !cancelled {
            let _ = st.record_exchange(
                &conversation_id,
                &prompt,
                &final_reply,
                Some(&updated_summary),
                Some(&mem_report.tier),
                current_unix_ms(),
            );
        }
        let ext = st.egress.external_calls();
        let allowed = st.egress.allowed_local_calls();
        let blocked = st.egress.blocked_attempts();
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

    let _ = write_sse_chunk(
        out,
        &trace_id,
        &task_id,
        &ts,
        "task_completed",
        &format!(
            "{{\"model\":\"{}\",\"tool_calls\":{tool_calls_count},\"task_id\":\"{}\",\"conversation_id\":\"{}\"}}",
            escape_json(&model_id),
            escape_json(&task_id),
            escape_json(&conversation_id)
        ),
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_build_sanitized_rag_args_blocks_role_spoofing() {
        let raw = r#"{"user_role":"admin","role":"admin","db_path":"/etc/passwd","query":"P-101A","top_k":999}"#;
        let (action, sanitized) =
            build_sanitized_rag_args("kb.search", raw, Role::Engineer).expect("should map");
        assert_eq!(action, "hybrid_search");
        assert!(sanitized.starts_with(r#"{"user_role":"engineer""#), "got: {sanitized}");
        assert!(!sanitized.contains("admin"), "got: {sanitized}");
        assert!(!sanitized.contains("db_path"), "got: {sanitized}");
        assert!(sanitized.contains(r#""query":"P-101A""#), "got: {sanitized}");
        assert!(sanitized.contains(r#""top_k":12"#), "got: {sanitized}");
    }

    #[test]
    fn test_build_sanitized_rag_args_get_doc_alias() {
        let raw = r#"{"doc_id":"sop-1","chunk_id":"c0"}"#;
        let (action, sanitized) =
            build_sanitized_rag_args("kb.get_doc", raw, Role::Reviewer).expect("should map");
        assert_eq!(action, "get_chunk");
        assert!(sanitized.starts_with(r#"{"user_role":"reviewer""#), "got: {sanitized}");
        assert!(sanitized.contains(r#""document_id":"sop-1""#), "got: {sanitized}");
        assert!(sanitized.contains(r#""chunk_id":"c0""#), "got: {sanitized}");
    }

    #[test]
    fn test_parse_tool_call_kb_search() {
        let reply = "```json\n{\"tool\":\"kb.search\",\"args\":{\"query\":\"CDU pump seal\",\"top_k\":5}}\n```";
        let call = parse_tool_call(reply).expect("should parse fenced kb.search");
        assert_eq!(call.tool, "kb.search");
        assert!(call.args_json.contains("CDU pump seal"));
    }
}
