//! Bounded autonomous multi-step agent tool loop (`POST /api/agent/run`).
//!
//! Reuses `lc-agent::AgentLoopGuard`, `lc-policy::evaluate`, and the isolated
//! Python `backend.worker_runner` JSON-RPC bridge with zero external crates.

use std::io::Write;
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

use crate::auth::{
    extract_json_bool, extract_json_string, extract_json_string_array, extract_json_u64,
    role_to_str,
};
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

const MAX_AGENT_TURNS: u32 = 25;

const AGENT_SYSTEM_PROMPT: &str = "\
You are LocalCodex, a sovereign on-premise AI agent running locally.\n\
You can call one or more local tools per turn using native tool calls (or by replying with a JSON object: {\"tool\": \"sandbox.run\", \"args\": {\"code\": \"print(12 * 12)\"}}).\n\
When the user asks to create, edit, append, modify, or fix a file in the active workspace folder, ALWAYS call the appropriate fs.* tool (fs.write, fs.edit, fs.append) directly to update the file on disk. NEVER paste replacement code in chat without modifying the file. After editing, give a concise summary of what changed.\n\
Research & Sovereignty Guardrails:\n\
- When asked to analyze, report on, compare, or build a dashboard/HTML visual from the Knowledge Base, ALWAYS call `kb.analytics` (and `kb.search` / `kb.list_docs` for specific excerpts) BEFORE calling `fs.write`.\n\
- NEVER invent approximate counts like '40+', '20+', '15+' or guess acronym meanings (e.g., never assume GPA means General Power of Attorney without checking the documents). Use ONLY exact counts and verified facts from tool outputs.\n\
- ZERO EXTERNAL CDNs: Any HTML, CSS, or JS file you write MUST be 100% self-contained offline. NEVER include `<link>` or `<script>` tags pointing to `https://` CDNs (no FontAwesome CDN, Google Fonts, Chart.js CDN, etc.) — use inline SVG icons and inline CSS/JS only.\n\
Available tools:\n\
- sandbox.run: Execute isolated Python math/logic. args: {\"code\": \"<python>\"}\n\
- sandbox.check: Check Python code safety. args: {\"code\": \"<python>\"}\n\
- deliverable.docx: Create a sealed Word approval note. args: {\"title\": \"...\", \"summary\": \"...\", \"findings\": [{\"title\": \"Finding 1\", \"detail\": \"...\"}], \"recommendation\": \"...\"}\n\
- ocr.validate: Validate file header magic bytes. args: {\"filename\": \"...\", \"size_bytes\": 1024}\n\
- kb.overview: Get a corpus-level overview of the entire local knowledge base (total documents, chunks, folder categories, sample filenames). args: {\"department\": \"<optional>\"}\n\
- kb.analytics: Run deterministic full-corpus analytics across EVERY document in the local knowledge base (exact mutually-exclusive category counts summing to total_documents, folder counts, insurer breakdown, financial years, policy numbers, vehicle registrations, and unindexed zip warnings). args: {\"department\": \"<optional>\", \"include_documents\": false}\n\
- kb.list_docs: List indexed knowledge base documents with optional filtering and pagination. args: {\"department\": \"<optional>\", \"limit\": 20, \"offset\": 0, \"search\": \"<optional>\"}\n\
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
        "kb.overview" => {
            let mut parts = vec![format!("\"user_role\":\"{}\"", escape_json(role))];
            if let Some(dept) = extract_json_string(raw_args_json, "department")
                .filter(|d| !d.trim().is_empty())
            {
                parts.push(format!("\"department\":\"{}\"", escape_json(&dept)));
            }
            Some(("kb_overview", format!("{{{}}}", parts.join(","))))
        }
        "kb.analytics" => {
            let mut parts = vec![format!("\"user_role\":\"{}\"", escape_json(role))];
            if let Some(dept) = extract_json_string(raw_args_json, "department")
                .filter(|d| !d.trim().is_empty())
            {
                parts.push(format!("\"department\":\"{}\"", escape_json(&dept)));
            }
            let include_documents =
                extract_json_bool(raw_args_json, "include_documents").unwrap_or(false);
            parts.push(format!("\"include_documents\":{include_documents}"));
            Some(("kb_analytics", format!("{{{}}}", parts.join(","))))
        }
        "kb.list_docs" => {
            let mut parts = vec![format!("\"user_role\":\"{}\"", escape_json(role))];
            if let Some(dept) = extract_json_string(raw_args_json, "department")
                .filter(|d| !d.trim().is_empty())
            {
                parts.push(format!("\"department\":\"{}\"", escape_json(&dept)));
            }
            if let Some(limit) = extract_json_u64(raw_args_json, "limit") {
                parts.push(format!("\"limit\":{}", limit.clamp(1, 100)));
            }
            if let Some(offset) = extract_json_u64(raw_args_json, "offset") {
                parts.push(format!("\"offset\":{offset}"));
            }
            if let Some(search) = extract_json_string(raw_args_json, "search")
                .filter(|s| !s.trim().is_empty())
            {
                parts.push(format!("\"search\":\"{}\"", escape_json(&search)));
            }
            Some(("list_docs", format!("{{{}}}", parts.join(","))))
        }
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
    matches!(
        tool,
        "fs.list"
            | "fs.read"
            | "fs.search"
            | "fs.write"
            | "fs.edit"
            | "fs.append"
            | "fs.delete"
            | "fs.rename"
            | "fs.mkdir"
            | "shell.exec"
            | "git.status"
            | "git.diff"
    )
}

fn is_workspace_write_tool(tool: &str) -> bool {
    matches!(
        tool,
        "fs.write" | "fs.edit" | "fs.append" | "fs.delete" | "fs.rename" | "fs.mkdir" | "shell.exec"
    )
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
            let start_line = extract_json_u64(args_json, "start_line").map(|n| n as usize);
            let end_line = extract_json_u64(args_json, "end_line").map(|n| n as usize);
            if start_line.is_some() || end_line.is_some() {
                let s = start_line.unwrap_or(1);
                let e = end_line.unwrap_or(0);
                match workspace::read_file_lines(root, &path, s, e) {
                    Ok((res, actual_start, actual_end, total_lines)) => (
                        true,
                        format!(
                            "{{\"path\":\"{}\",\"language\":\"{}\",\"size_bytes\":{},\"start_line\":{actual_start},\"end_line\":{actual_end},\"total_lines\":{total_lines},\"truncated\":{},\"content\":\"{}\"}}",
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
            } else {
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
        }
        "fs.delete" => {
            let path = extract_json_string(args_json, "path").unwrap_or_default();
            let mut guard = match state.lock() {
                Ok(g) => g,
                Err(_) => return (false, "{\"error\":\"state lock error\"}".into(), None),
            };
            match workspace::delete_path_with_backup(root, &mut guard.workspace_backups, &path, now_ms) {
                Ok(rel) => {
                    let ctx = TraceContext::new(trace_id, task_id);
                    guard.append_audit(
                        &ctx,
                        now_ms,
                        "agent_workspace_delete",
                        format!("{{\"tool\":\"fs.delete\",\"path\":\"{}\"}}", escape_json(&rel)),
                    );
                    (
                        true,
                        format!("{{\"path\":\"{}\",\"deleted\":true}}", escape_json(&rel)),
                        None,
                    )
                }
                Err(e) => (false, format!("{{\"error\":\"{}\"}}", escape_json(&e.to_string())), None),
            }
        }
        "fs.rename" => {
            let from = extract_json_string(args_json, "from")
                .or_else(|| extract_json_string(args_json, "old_path"))
                .unwrap_or_default();
            let to = extract_json_string(args_json, "to")
                .or_else(|| extract_json_string(args_json, "new_path"))
                .unwrap_or_default();
            let mut guard = match state.lock() {
                Ok(g) => g,
                Err(_) => return (false, "{\"error\":\"state lock error\"}".into(), None),
            };
            match workspace::rename_path_jailed(root, &mut guard.workspace_backups, &from, &to, now_ms) {
                Ok(dest) => {
                    let ctx = TraceContext::new(trace_id, task_id);
                    guard.append_audit(
                        &ctx,
                        now_ms,
                        "agent_workspace_rename",
                        format!(
                            "{{\"tool\":\"fs.rename\",\"from\":\"{}\",\"to\":\"{}\"}}",
                            escape_json(&from),
                            escape_json(&dest)
                        ),
                    );
                    let d = dest.clone();
                    (
                        true,
                        format!(
                            "{{\"from\":\"{}\",\"to\":\"{}\",\"renamed\":true}}",
                            escape_json(&from),
                            escape_json(&dest)
                        ),
                        Some(d),
                    )
                }
                Err(e) => (false, format!("{{\"error\":\"{}\"}}", escape_json(&e.to_string())), None),
            }
        }
        "fs.mkdir" => {
            let path = extract_json_string(args_json, "path").unwrap_or_default();
            match workspace::create_dir_jailed(root, &path) {
                Ok(rel) => (
                    true,
                    format!("{{\"path\":\"{}\",\"created\":true}}", escape_json(&rel)),
                    None,
                ),
                Err(e) => (false, format!("{{\"error\":\"{}\"}}", escape_json(&e.to_string())), None),
            }
        }
        "shell.exec" => {
            let command = match extract_json_string(args_json, "command")
                .or_else(|| extract_json_string(args_json, "cmd"))
            {
                Some(c) if !c.trim().is_empty() => c,
                _ => return (false, "{\"error\":\"missing 'command'\"}".into(), None),
            };
            let timeout_secs = extract_json_u64(args_json, "timeout_secs").unwrap_or(30);
            if let Ok(mut guard) = state.lock() {
                let ctx = TraceContext::new(trace_id, task_id);
                guard.append_audit(
                    &ctx,
                    now_ms,
                    "agent_shell_exec",
                    format!("{{\"tool\":\"shell.exec\",\"command\":\"{}\"}}", escape_json(&command)),
                );
            }
            match workspace::run_workspace_command(root, &command, timeout_secs) {
                Ok(res) => (
                    res.exit_code == 0 && !res.timed_out,
                    format!(
                        "{{\"exit_code\":{},\"timed_out\":{},\"stdout\":\"{}\",\"stderr\":\"{}\"}}",
                        res.exit_code,
                        res.timed_out,
                        escape_json(&res.stdout),
                        escape_json(&res.stderr)
                    ),
                    None,
                ),
                Err(e) => (false, format!("{{\"error\":\"{}\"}}", escape_json(&e.to_string())), None),
            }
        }
        "git.status" => {
            match workspace::run_workspace_command(root, "git status --short", 15) {
                Ok(res) => (
                    res.exit_code == 0 && !res.timed_out,
                    format!(
                        "{{\"exit_code\":{},\"stdout\":\"{}\",\"stderr\":\"{}\"}}",
                        res.exit_code,
                        escape_json(&res.stdout),
                        escape_json(&res.stderr)
                    ),
                    None,
                ),
                Err(e) => (false, format!("{{\"error\":\"{}\"}}", escape_json(&e.to_string())), None),
            }
        }
        "git.diff" => {
            match workspace::run_workspace_command(root, "git diff --stat && git diff", 20) {
                Ok(res) => (
                    res.exit_code == 0 && !res.timed_out,
                    format!(
                        "{{\"exit_code\":{},\"stdout\":\"{}\",\"stderr\":\"{}\"}}",
                        res.exit_code,
                        escape_json(&res.stdout),
                        escape_json(&res.stderr)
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
        "fs.append" => {
            let path = extract_json_string(args_json, "path").unwrap_or_default();
            let content = match extract_json_string(args_json, "content") {
                Some(c) => c,
                None => return (false, "{\"error\":\"missing 'content'\"}".into(), None),
            };
            let mut guard = match state.lock() {
                Ok(g) => g,
                Err(_) => return (false, "{\"error\":\"state lock error\"}".into(), None),
            };
            match workspace::append_file_with_backup(root, &mut guard.workspace_backups, &path, &content, now_ms) {
                Ok(res) => {
                    let ctx = TraceContext::new(trace_id, task_id);
                    guard.append_audit(
                        &ctx,
                        now_ms,
                        "agent_workspace_append",
                        format!(
                            "{{\"tool\":\"fs.append\",\"path\":\"{}\",\"size_bytes\":{}}}",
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

#[derive(Debug, Clone)]
struct AgentMessage {
    role: String,                    // "system" | "user" | "assistant" | "tool"
    content: String,
    tool_calls_json: Option<String>, // raw JSON array string for role=="assistant"
    tool_name: Option<String>,       // tool name for role=="tool"
}

impl AgentMessage {
    fn from_chat(msg: ChatMessage) -> Self {
        Self {
            role: msg.role,
            content: msg.content,
            tool_calls_json: None,
            tool_name: None,
        }
    }

    fn new_plain(role: impl Into<String>, content: impl Into<String>) -> Self {
        Self {
            role: role.into(),
            content: content.into(),
            tool_calls_json: None,
            tool_name: None,
        }
    }

    fn to_json(&self) -> String {
        let mut out = format!(
            "{{\"role\":\"{}\",\"content\":\"{}\"",
            escape_json(&self.role),
            escape_json(&self.content)
        );
        if self.role == "assistant" {
            if let Some(ref tc) = self.tool_calls_json {
                if !tc.trim().is_empty() {
                    out.push_str(",\"tool_calls\":");
                    out.push_str(tc);
                }
            }
        }
        if self.role == "tool" {
            if let Some(ref tn) = self.tool_name {
                if !tn.trim().is_empty() {
                    out.push_str(",\"tool_name\":\"");
                    out.push_str(&escape_json(tn));
                    out.push('"');
                }
            }
        }
        out.push('}');
        out
    }
}

#[derive(Debug, Clone)]
struct OllamaTurn {
    content: String,
    thinking: Option<String>,
    native_tool_calls: Vec<ParsedToolCall>,
    raw_tool_calls_json: Option<String>,
    done_reason: Option<String>,
}

/// Decodes an HTTP `Transfer-Encoding: chunked` body into a plain string.
fn decode_chunked_body(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    loop {
        let Some((size_line, after_size)) = rest.split_once("\r\n") else {
            // Fallback: return whatever remains if framing is incomplete.
            out.push_str(rest);
            break;
        };
        let hex_part = size_line.split(';').next().unwrap_or("").trim();
        let Ok(chunk_len) = usize::from_str_radix(hex_part, 16) else {
            out.push_str(rest);
            break;
        };
        if chunk_len == 0 {
            break;
        }
        let take = chunk_len.min(after_size.len());
        out.push_str(&after_size[..take]);
        let after_chunk = &after_size[take..];
        rest = after_chunk.strip_prefix("\r\n").unwrap_or(after_chunk);
    }
    out
}

/// Parses an HTTP/1.1 response into `(status_code, decoded_body)`.
///
/// Defaults `status_code` to `200` if the status line cannot be parsed, and
/// decodes `Transfer-Encoding: chunked` bodies automatically.
pub(crate) fn parse_http_response(raw: &str) -> (u16, String) {
    let Some((head, body)) = raw.split_once("\r\n\r\n") else {
        return (200, raw.to_string());
    };
    let status = head
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .unwrap_or(200);
    let is_chunked = head.lines().skip(1).any(|line| {
        if let Some((name, value)) = line.split_once(':') {
            name.trim().eq_ignore_ascii_case("transfer-encoding")
                && value.to_ascii_lowercase().contains("chunked")
        } else {
            false
        }
    });
    let decoded = if is_chunked {
        decode_chunked_body(body)
    } else {
        body.to_string()
    };
    (status, decoded)
}

/// Collapses whitespace and truncates an error string so raw multi-KB JSON is never shown.
pub(crate) fn truncate_error_summary(raw: &str, max_chars: usize) -> String {
    let collapsed = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.chars().count() <= max_chars {
        collapsed
    } else {
        let mut s: String = collapsed.chars().take(max_chars.saturating_sub(3)).collect();
        s.push_str("...");
        s
    }
}

/// Returns `true` when an Ollama transport/server error is safe to retry.
pub(crate) fn is_transient_ollama_error(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    if lower.contains("blocked non-loopback") || lower.contains("connection refused") {
        return false;
    }
    lower.contains("timed out")
        || lower.contains("timeout")
        || lower.contains("reset")
        || lower.contains("broken pipe")
        || lower.contains("eof")
        || lower.contains("http 5")
        || lower.contains("missing content or tool_calls")
        || lower.contains("empty ollama reply")
        || lower.contains("malformed")
}

/// Builds a concise partial-completion message when an agent run fails after tool calls succeeded.
pub(crate) fn build_partial_summary(
    tool_calls_count: usize,
    written_files: &[String],
    error: &str,
) -> String {
    let mut out = format!(
        "I completed {tool_calls_count} tool action{} before encountering a model error.",
        if tool_calls_count == 1 { "" } else { "s" }
    );
    if !written_files.is_empty() {
        out.push_str("\n\nFiles created or updated:\n");
        for path in written_files {
            out.push_str("- `");
            out.push_str(path);
            out.push_str("`\n");
        }
    }
    out.push_str(&format!("\nError: {}", truncate_error_summary(error, 240)));
    out
}

fn build_ollama_tools_json(has_workspace: bool) -> String {
    let mut tools = vec![
        r#"{"type":"function","function":{"name":"kb.overview","description":"Get a corpus-level overview of the entire indexed Knowledge Base (total docs, chunks, folder categories, sample filenames).","parameters":{"type":"object","properties":{"department":{"type":"string"}}}}}"#,
        r#"{"type":"function","function":{"name":"kb.analytics","description":"Run deterministic full-corpus analytics across EVERY document in the local knowledge base (exact mutually-exclusive category counts summing to total_documents, folder counts, insurer breakdown, financial years, policy numbers, vehicle registrations, and unindexed zip warnings).","parameters":{"type":"object","properties":{"department":{"type":"string"},"include_documents":{"type":"boolean"}}}}}"#,
        r#"{"type":"function","function":{"name":"kb.list_docs","description":"List indexed Knowledge Base documents with optional filtering and pagination.","parameters":{"type":"object","properties":{"department":{"type":"string"},"limit":{"type":"integer"},"offset":{"type":"integer"},"search":{"type":"string"}}}}}"#,
        r#"{"type":"function","function":{"name":"kb.search","description":"Hybrid search indexed Knowledge Base documents with RBAC.","parameters":{"type":"object","properties":{"query":{"type":"string"},"top_k":{"type":"integer"}},"required":["query"]}}}"#,
        r#"{"type":"function","function":{"name":"kb.get_doc","description":"Read a specific KB document chunk by id.","parameters":{"type":"object","properties":{"document_id":{"type":"string"},"chunk_id":{"type":"string"}},"required":["document_id","chunk_id"]}}}"#,
        r#"{"type":"function","function":{"name":"sandbox.run","description":"Execute isolated Python math/logic.","parameters":{"type":"object","properties":{"code":{"type":"string"}},"required":["code"]}}}"#,
        r#"{"type":"function","function":{"name":"sandbox.check","description":"Check Python code safety.","parameters":{"type":"object","properties":{"code":{"type":"string"}},"required":["code"]}}}"#,
        r#"{"type":"function","function":{"name":"deliverable.docx","description":"Create a sealed Word approval note.","parameters":{"type":"object","properties":{"title":{"type":"string"},"summary":{"type":"string"},"recommendation":{"type":"string"}},"required":["title","summary"]}}}"#,
        r#"{"type":"function","function":{"name":"ocr.validate","description":"Validate file header magic bytes.","parameters":{"type":"object","properties":{"filename":{"type":"string"},"size_bytes":{"type":"integer"}},"required":["filename"]}}}"#,
    ];
    if has_workspace {
        tools.extend([
            r#"{"type":"function","function":{"name":"fs.list","description":"List files and subdirectories inside the active workspace folder.","parameters":{"type":"object","properties":{"dir":{"type":"string"},"depth":{"type":"integer"}}}}}"#,
            r#"{"type":"function","function":{"name":"fs.read","description":"Read a UTF-8 text file inside the active workspace folder (supports optional 1-indexed start_line/end_line).","parameters":{"type":"object","properties":{"path":{"type":"string"},"start_line":{"type":"integer"},"end_line":{"type":"integer"}},"required":["path"]}}}"#,
            r#"{"type":"function","function":{"name":"fs.search","description":"Case-insensitive substring search across files in the active workspace folder.","parameters":{"type":"object","properties":{"query":{"type":"string"},"path":{"type":"string"}},"required":["query"]}}}"#,
            r#"{"type":"function","function":{"name":"fs.write","description":"Create or overwrite a file inside the active workspace folder (auto-backed up).","parameters":{"type":"object","properties":{"path":{"type":"string"},"content":{"type":"string"}},"required":["path","content"]}}}"#,
            r#"{"type":"function","function":{"name":"fs.append","description":"Append text to an existing or new file inside the active workspace folder (auto-backed up).","parameters":{"type":"object","properties":{"path":{"type":"string"},"content":{"type":"string"}},"required":["path","content"]}}}"#,
            r#"{"type":"function","function":{"name":"fs.edit","description":"Replace exact target text in an existing file inside the active workspace folder (auto-backed up).","parameters":{"type":"object","properties":{"path":{"type":"string"},"target":{"type":"string"},"replacement":{"type":"string"}},"required":["path","target","replacement"]}}}"#,
            r#"{"type":"function","function":{"name":"fs.delete","description":"Delete a file (with backup) or empty directory inside the active workspace folder.","parameters":{"type":"object","properties":{"path":{"type":"string"}},"required":["path"]}}}"#,
            r#"{"type":"function","function":{"name":"fs.rename","description":"Move or rename a file/directory strictly inside the active workspace folder.","parameters":{"type":"object","properties":{"from":{"type":"string"},"to":{"type":"string"}},"required":["from","to"]}}}"#,
            r#"{"type":"function","function":{"name":"fs.mkdir","description":"Create a directory (and parents) strictly inside the active workspace folder.","parameters":{"type":"object","properties":{"path":{"type":"string"}},"required":["path"]}}}"#,
            r#"{"type":"function","function":{"name":"shell.exec","description":"Run a timeout-bounded shell command inside the active workspace folder (for tests, builds, linters, inspection).","parameters":{"type":"object","properties":{"command":{"type":"string"},"timeout_secs":{"type":"integer"}},"required":["command"]}}}"#,
            r#"{"type":"function","function":{"name":"git.status","description":"Show git status --short in the active workspace folder.","parameters":{"type":"object","properties":{}}}}"#,
            r#"{"type":"function","function":{"name":"git.diff","description":"Show git diff --stat and diff in the active workspace folder.","parameters":{"type":"object","properties":{}}}}"#,
        ]);
    }
    format!("[{}]", tools.join(","))
}

fn split_json_array_objects(array_json: &str) -> Vec<String> {
    let trimmed = array_json.trim();
    let Some(inner) = trimmed.strip_prefix('[').and_then(|s| s.strip_suffix(']')) else {
        return Vec::new();
    };
    let mut objects = Vec::new();
    let mut depth = 0usize;
    let mut in_str = false;
    let mut escaped = false;
    let mut obj_start: Option<usize> = None;

    for (idx, ch) in inner.char_indices() {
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
            '{' => {
                if depth == 0 {
                    obj_start = Some(idx);
                }
                depth += 1;
            }
            '}' => {
                if depth > 0 {
                    depth -= 1;
                    if depth == 0 {
                        if let Some(start) = obj_start.take() {
                            objects.push(inner[start..=idx].to_string());
                        }
                    }
                }
            }
            _ => {}
        }
    }
    objects
}

fn parse_all_native_tool_calls(body: &str) -> Vec<ParsedToolCall> {
    let Some(arr) = extract_raw_array(body, "tool_calls") else {
        return Vec::new();
    };
    let mut calls = Vec::new();
    for obj in split_json_array_objects(&arr) {
        let Some(fn_obj) = extract_raw_object(&obj, "function") else {
            continue;
        };
        let Some(name) = extract_json_string(&fn_obj, "name") else {
            continue;
        };
        if name.trim().is_empty() {
            continue;
        }
        let args_json = extract_raw_object(&fn_obj, "arguments")
            .or_else(|| {
                // Some OpenAI/Ollama bridges serialize arguments as a JSON string.
                let s = extract_json_string(&fn_obj, "arguments")?;
                if s.trim_start().starts_with('{') {
                    Some(s)
                } else {
                    None
                }
            })
            .unwrap_or_else(|| "{}".to_string());
        calls.push(ParsedToolCall {
            tool: name,
            args_json,
        });
    }
    calls
}

#[allow(dead_code)]
fn parse_native_tool_call(body: &str) -> Option<ParsedToolCall> {
    parse_all_native_tool_calls(body).into_iter().next()
}

fn call_ollama_chat(
    model_id: &str,
    messages: &[AgentMessage],
    num_ctx: u32,
    think: bool,
    has_workspace: bool,
    out: &mut impl Write,
    trace_id: &str,
    task_id: &str,
    ts: &str,
) -> Result<OllamaTurn, String> {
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

    let msg_json: Vec<String> = messages.iter().map(|m| m.to_json()).collect();
    let keep_alive = ollama_keep_alive();
    let tools_json = build_ollama_tools_json(has_workspace);
    let payload = format!(
        "{{\"model\":\"{}\",\"messages\":[{}],\"tools\":{tools_json},\"stream\":true,\"think\":{think},\"keep_alive\":\"{}\",\"options\":{{\"num_predict\":8192,\"num_ctx\":{num_ctx},\"temperature\":0.2}}}}",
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
    let _ = stream.set_write_timeout(Some(Duration::from_secs(30)));
    let _ = stream.set_read_timeout(Some(Duration::from_secs(180)));
    stream
        .write_all(http_req.as_bytes())
        .map_err(|e| format!("failed writing Ollama request: {e}"))?;
    stream
        .flush()
        .map_err(|e| format!("failed flushing Ollama request: {e}"))?;

    let mut reader = std::io::BufReader::new(stream);
    let mut status: u16 = 200;
    let mut line_buf = String::new();
    let mut saw_status = false;
    loop {
        line_buf.clear();
        let n = std::io::BufRead::read_line(&mut reader, &mut line_buf)
            .map_err(|e| format!("failed reading Ollama headers: {e}"))?;
        if n == 0 {
            return Err("malformed Ollama HTTP response".to_string());
        }
        if !saw_status {
            saw_status = true;
            if let Some(code_str) = line_buf.split_whitespace().nth(1) {
                status = code_str.parse::<u16>().unwrap_or(200);
            }
        }
        if line_buf == "\r\n" || line_buf == "\n" {
            break;
        }
    }

    let mut content = String::new();
    let mut thinking = String::new();
    let mut raw_tool_calls_json: Option<String> = None;
    let mut native_tool_calls: Vec<ParsedToolCall> = Vec::new();
    let mut done_reason: Option<String> = None;
    let mut raw_error_body = String::new();
    loop {
        line_buf.clear();
        let n = std::io::BufRead::read_line(&mut reader, &mut line_buf)
            .map_err(|e| format!("failed reading Ollama stream: {e}"))?;
        if n == 0 {
            break;
        }
        let chunk = line_buf.trim();
        if chunk.is_empty() || !chunk.starts_with('{') {
            continue;
        }
        if status >= 400 {
            raw_error_body.push_str(chunk);
            continue;
        }
        if let Some(err) = extract_json_string(chunk, "error").filter(|e| !e.trim().is_empty()) {
            return Err(format!(
                "Ollama HTTP {status}: {}",
                truncate_error_summary(&err, 240)
            ));
        }
        if let Some(delta_think) = extract_json_string(chunk, "thinking").filter(|s| !s.is_empty()) {
            thinking.push_str(&delta_think);
            let _ = write_sse_chunk(
                out,
                trace_id,
                task_id,
                ts,
                "thought_delta",
                &format!(
                    "{{\"turn\":1,\"text\":\"{}\"}}",
                    escape_json(&delta_think)
                ),
            );
            let _ = out.flush();
        }
        if let Some(delta_content) = extract_json_string(chunk, "content").filter(|s| !s.is_empty()) {
            content.push_str(&delta_content);
            let _ = write_sse_chunk(
                out,
                trace_id,
                task_id,
                ts,
                "thought_delta",
                &format!(
                    "{{\"turn\":1,\"text\":\"{}\"}}",
                    escape_json(&delta_content)
                ),
            );
            let _ = out.flush();
        }
        if let Some(tc_raw) = extract_raw_array(chunk, "tool_calls") {
            let parsed = parse_all_native_tool_calls(chunk);
            if !parsed.is_empty() {
                native_tool_calls.extend(parsed);
                raw_tool_calls_json = Some(tc_raw);
            }
        }
        if let Some(dr) = extract_json_string(chunk, "done_reason") {
            done_reason = Some(dr);
        }
    }

    if status >= 400 {
        let json_error = extract_json_string(&raw_error_body, "error").unwrap_or(raw_error_body);
        return Err(format!(
            "Ollama HTTP {status}: {}",
            truncate_error_summary(&json_error, 240)
        ));
    }

    let thinking_opt = if thinking.trim().is_empty() {
        None
    } else {
        Some(thinking)
    };
    if native_tool_calls.is_empty() && content.is_empty() && thinking_opt.is_none() {
        return Err(format!(
            "empty Ollama reply (done_reason={})",
            done_reason.as_deref().unwrap_or("unknown")
        ));
    }
    Ok(OllamaTurn {
        content,
        thinking: thinking_opt,
        native_tool_calls,
        raw_tool_calls_json,
        done_reason,
    })
}

fn call_ollama_chat_with_retry(
    model_id: &str,
    messages: &[AgentMessage],
    num_ctx: u32,
    think: bool,
    has_workspace: bool,
    out: &mut impl Write,
    trace_id: &str,
    task_id: &str,
    ts: &str,
) -> Result<OllamaTurn, String> {
    let backoffs_ms = [500u64, 1500u64];
    let mut attempt = 0usize;
    loop {
        match call_ollama_chat(
            model_id,
            messages,
            num_ctx,
            think,
            has_workspace,
            out,
            trace_id,
            task_id,
            ts,
        ) {
            Ok(turn) => return Ok(turn),
            Err(err) => {
                if attempt < backoffs_ms.len() && is_transient_ollama_error(&err) {
                    let delay = backoffs_ms[attempt];
                    let next_attempt = attempt + 2;
                    let _ = write_sse_chunk(
                        out,
                        trace_id,
                        task_id,
                        ts,
                        "model_loading",
                        &format!(
                            "{{\"model\":\"{}\",\"retrying\":true,\"attempt\":{next_attempt},\"reason\":\"{}\"}}",
                            escape_json(model_id),
                            escape_json(&truncate_error_summary(&err, 120))
                        ),
                    );
                    std::thread::sleep(Duration::from_millis(delay));
                    attempt += 1;
                    continue;
                }
                return Err(err);
            }
        }
    }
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
        use_kb,
        kb_department,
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
        let use_kb = extract_json_bool(&req.body, "use_kb").unwrap_or(false);
        let kb_department = extract_json_string(&req.body, "kb_department")
            .filter(|d| !d.trim().is_empty());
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
            use_kb,
            kb_department,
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
    if use_kb && is_live_llm_enabled() {
        let raw_dept = kb_department
            .as_deref()
            .filter(|d| !d.trim().is_empty())
            .map(|d| format!("{{\"department\":\"{}\"}}", escape_json(d.trim())))
            .unwrap_or_else(|| "{}".to_string());
        if let Some((action, sanitized)) =
            build_sanitized_rag_args("kb.overview", &raw_dept, user_role)
        {
            let (ok, overview_json, _) =
                run_python_worker(&trace_id, &task_id, "rag", action, &sanitized);
            if ok && !overview_json.trim().is_empty() {
                let compact = if overview_json.chars().count() > 4000 {
                    format!(
                        "{}... (truncated; call kb.overview or kb.analytics for full data)",
                        overview_json.chars().take(4000).collect::<String>()
                    )
                } else {
                    overview_json
                };
                base_prompt.push_str(&format!(
                    "\n\n[KB_OVERVIEW]\nKnowledge Base is ENABLED for this request (role={}). Corpus snapshot:\n{}\nUse kb.analytics for exact counts/breakdowns across every document, kb.list_docs to browse, and kb.search/kb.get_doc for exact excerpts and citations.",
                    role_to_str(user_role),
                    compact
                ));
            }
        }
    }
    let mut workspace_files_summary = String::new();
    if let Some(ref ws_root) = workspace_root {
        let tree_lines: Vec<String> = workspace::list_tree(ws_root, "", 2, 50)
            .unwrap_or_default()
            .into_iter()
            .map(|e| {
                if e.kind == "dir" {
                    format!("- {}/", e.path)
                } else {
                    format!("- {} ({} bytes)", e.path, e.size_bytes)
                }
            })
            .collect();
        workspace_files_summary = if tree_lines.is_empty() {
            "(empty folder)".to_string()
        } else {
            tree_lines.join("\n")
        };
        base_prompt.push_str(&format!(
            "\n\nActive workspace folder: {}\n\
Current files in workspace:\n{}\n\n\
You HAVE direct read/write access to this folder through the workspace tools below. NEVER claim you cannot access local files, even if earlier messages in the conversation did.\n\
When the user asks to create, edit, append, modify, or fix a file in the active workspace folder, ALWAYS call the appropriate fs.* tool (fs.write, fs.edit, fs.append) directly to update the file on disk. NEVER paste replacement code in chat without modifying the file. After editing, give a concise summary of what changed.\n\
Always call fs.list/fs.read/fs.search to inspect files, and call fs.write/fs.append/fs.edit to create, append, or modify files directly inside this folder (strictly jailed; writes/edits are auto-backed up and undoable).\n\
Workspace tools:\n\
- fs.list: List files/dirs. args: {{\"dir\": \"\", \"depth\": 2}}\n\
- fs.read: Read UTF-8 text file. args: {{\"path\": \"src/main.rs\"}}\n\
- fs.search: Case-insensitive text search. args: {{\"query\": \"...\", \"path\": \"\"}}\n\
- fs.write: Create or overwrite file (auto-backed up). args: {{\"path\": \"...\", \"content\": \"...\"}}\n\
- fs.append: Append text to existing or new file (auto-backed up). args: {{\"path\": \"...\", \"content\": \"...\"}}\n\
- fs.edit: Replace exact text in existing file (auto-backed up). args: {{\"path\": \"...\", \"target\": \"...\", \"replacement\": \"...\"}}",
            workspace::display_path(ws_root),
            workspace_files_summary
        ));
    }
    let system_prompt = match format_memory_system_prefix(pinned_system.as_deref(), &updated_summary) {
        Some(prefix) => format!("{base_prompt}\n\n{prefix}"),
        None => base_prompt,
    };
    let mut messages = vec![AgentMessage::new_plain("system", system_prompt)];
    // Filter out prior assistant refusal boilerplate when a live workspace is mounted
    // so small local models do not mimic past "I cannot access your files" messages.
    if workspace_root.is_some() {
        for msg in compacted_history {
            let lower = msg.content.to_ascii_lowercase();
            let is_refusal = msg.role == "assistant"
                && (lower.contains("cannot directly access")
                    || lower.contains("cannot see the files")
                    || lower.contains("do not have a \"file explorer\"")
                    || lower.contains("can't access your local"));
            if !is_refusal {
                messages.push(AgentMessage::from_chat(msg));
            }
        }
        messages.push(AgentMessage::new_plain(
            "system",
            format!(
                "[LIVE_WORKSPACE_READY]\nMounted files:\n{}\nUse fs.read / fs.list / fs.search / fs.write / fs.append / fs.edit tool calls directly. Never paste replacement code in chat without updating the file on disk.",
                workspace_files_summary
            ),
        ));
    } else {
        messages.extend(compacted_history.into_iter().map(AgentMessage::from_chat));
    }
    messages.push(AgentMessage::new_plain("user", prompt.clone()));
    let mut guard_loop = AgentLoopGuard::new(MAX_AGENT_TURNS);
    let mut created_artifacts: Vec<PathBuf> = Vec::new();
    let mut written_files: Vec<String> = Vec::new();
    let mut tool_calls_count: usize = 0;
    let mut final_reply = String::new();
    let mut cancelled = false;
    let mut last_error: Option<String> = None;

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

            let ollama_turn = match call_ollama_chat_with_retry(
                &model_id,
                &messages,
                num_ctx,
                think,
                workspace_root.is_some(),
                out,
                &trace_id,
                &task_id,
                &ts,
            ) {
                Ok(r) => r,
                Err(e) => {
                    let summary = truncate_error_summary(&e, 280);
                    last_error = Some(summary.clone());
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
            };
            if let Some(thinking) = &ollama_turn.thinking {
                let block = format!("<think>{thinking}</think>\n\n");
                let _ = write_sse_chunk(
                    out,
                    &trace_id,
                    &task_id,
                    &ts,
                    "token_delta",
                    &format!("{{\"delta\":\"{}\"}}", escape_json(&block)),
                );
            }
            let calls: Vec<ParsedToolCall> = if !ollama_turn.native_tool_calls.is_empty() {
                ollama_turn.native_tool_calls.clone()
            } else if let Some(parsed) = parse_tool_call(&ollama_turn.content) {
                vec![parsed]
            } else {
                Vec::new()
            };

            if !calls.is_empty() {
                let raw_tc = ollama_turn.raw_tool_calls_json.clone();
                messages.push(AgentMessage {
                    role: "assistant".into(),
                    content: ollama_turn.content.clone(),
                    tool_calls_json: raw_tc,
                    tool_name: None,
                });

                let mut circuit_tripped = false;
                for call in calls {
                    let sanitized_rag =
                        build_sanitized_rag_args(&call.tool, &call.args_json, user_role);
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
                            messages.push(AgentMessage {
                                role: "tool".into(),
                                content: err,
                                tool_calls_json: None,
                                tool_name: Some(call.tool.clone()),
                            });
                            continue;
                        };
                        if mode == PermissionMode::Plan && is_workspace_write_tool(&call.tool) {
                            let err = "{\"error\":\"workspace writes are blocked in Plan Only mode\"}".to_string();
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
                            messages.push(AgentMessage {
                                role: "tool".into(),
                                content: err,
                                tool_calls_json: None,
                                tool_name: Some(call.tool.clone()),
                            });
                            continue;
                        }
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
                            "kb.search" | "kb.get_doc" | "kb.overview" | "kb.list_docs"
                            | "kb.analytics" => "kb.search",
                            _ => "unknown.tool",
                        };
                        let outcome = lc_policy::evaluate(
                            user_role,
                            mode,
                            &ToolRequest::new(policy_tool, &call.tool),
                        );
                        if outcome.decision == Decision::Deny {
                            let err = format!(
                                "{{\"error\":\"policy denied: {}\"}}",
                                escape_json(outcome.reason)
                            );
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
                            messages.push(AgentMessage {
                                role: "tool".into(),
                                content: err,
                                tool_calls_json: None,
                                tool_name: Some(call.tool.clone()),
                            });
                            continue;
                        }
                        let (ok, res, ap) = match map_tool_to_worker(
                            &call.tool,
                            &call.args_json,
                            &task_id,
                            user_role,
                        ) {
                            Some((worker, action, args_json)) => {
                                run_python_worker(&trace_id, &task_id, worker, action, &args_json)
                            }
                            None => (
                                false,
                                format!(
                                    "{{\"error\":\"unsupported tool '{}'\"}}",
                                    escape_json(&call.tool)
                                ),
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
                        if !written_files.contains(ap) {
                            written_files.push(ap.clone());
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

                    messages.push(AgentMessage {
                        role: "tool".into(),
                        content: result_json,
                        tool_calls_json: None,
                        tool_name: Some(call.tool.clone()),
                    });

                    if ok {
                        guard_loop.record_success();
                    } else if guard_loop.record_error(&call.tool).is_err() {
                        let msg = "circuit breaker tripped after repeated tool errors";
                        last_error = Some(msg.to_string());
                        let _ = write_sse_chunk(
                            out,
                            &trace_id,
                            &task_id,
                            &ts,
                            "model_error",
                            &format!("{{\"error\":\"{msg}\"}}"),
                        );
                        circuit_tripped = true;
                        break;
                    }
                }
                if circuit_tripped {
                    break;
                }
            } else if ollama_turn.content.trim().is_empty() && ollama_turn.thinking.is_some() {
                let thinking_text = ollama_turn.thinking.clone().unwrap_or_default();
                let reason_note = match &ollama_turn.done_reason {
                    Some(dr) => format!("turn ended inside reasoning (done_reason={dr}); requesting final answer"),
                    None => "turn ended inside reasoning; requesting final answer".to_string(),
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
                let mut recovery_messages = messages.clone();
                recovery_messages.push(AgentMessage::new_plain(
                    "user",
                    "Your previous turn ended inside reasoning without producing a final user-facing answer. Now reply directly and concisely to the user with the final answer, summarizing any files or actions already completed.",
                ));
                let recovered = call_ollama_chat(
                    &model_id,
                    &recovery_messages,
                    num_ctx,
                    false,
                    workspace_root.is_some(),
                    out,
                    &trace_id,
                    &task_id,
                    &ts,
                )
                .ok()
                .map(|r| r.content)
                .filter(|c| !c.trim().is_empty());
                final_reply = recovered.unwrap_or(thinking_text);
                let _ = write_sse_chunk(
                    out,
                    &trace_id,
                    &task_id,
                    &ts,
                    "token_delta",
                    &format!("{{\"delta\":\"{}\"}}", escape_json(&final_reply)),
                );
                break;
            } else {
                final_reply = ollama_turn.content;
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

    if final_reply.is_empty() && !cancelled {
        if let Some(ref err) = last_error {
            if tool_calls_count > 0 || !written_files.is_empty() {
                final_reply = build_partial_summary(tool_calls_count, &written_files, err);
                let _ = write_sse_chunk(
                    out,
                    &trace_id,
                    &task_id,
                    &ts,
                    "token_delta",
                    &format!("{{\"delta\":\"{}\"}}", escape_json(&final_reply)),
                );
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

    let error_fields = match &last_error {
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
            "{{\"model\":\"{}\",\"tool_calls\":{tool_calls_count},\"task_id\":\"{}\",\"conversation_id\":\"{}\"{error_fields}}}",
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
    fn test_build_sanitized_rag_args_kb_analytics_defaults_and_blocks_spoofing() {
        let raw = r#"{"user_role":"admin","department":"insurance","extra":"ignored"}"#;
        let (action, sanitized) =
            build_sanitized_rag_args("kb.analytics", raw, Role::Engineer).expect("should map");
        assert_eq!(action, "kb_analytics");
        assert!(
            sanitized.starts_with(r#"{"user_role":"engineer""#),
            "got: {sanitized}"
        );
        assert!(!sanitized.contains("admin"), "got: {sanitized}");
        assert!(!sanitized.contains("extra"), "got: {sanitized}");
        assert!(
            sanitized.contains(r#""department":"insurance""#),
            "got: {sanitized}"
        );
        assert!(
            sanitized.contains(r#""include_documents":false"#),
            "got: {sanitized}"
        );

        let raw_true = r#"{"include_documents":true}"#;
        let (_, sanitized_true) =
            build_sanitized_rag_args("kb.analytics", raw_true, Role::Admin).expect("should map");
        assert!(
            sanitized_true.contains(r#""include_documents":true"#),
            "got: {sanitized_true}"
        );
    }

    #[test]
    fn test_ollama_tools_and_prompt_include_kb_analytics_and_guardrails() {
        let tools = build_ollama_tools_json(false);
        assert!(tools.contains("kb.analytics"));
        assert!(tools.contains("include_documents"));
        assert!(AGENT_SYSTEM_PROMPT.contains("kb.analytics"));
        assert!(AGENT_SYSTEM_PROMPT.contains("ZERO EXTERNAL CDNs"));
        assert!(AGENT_SYSTEM_PROMPT.contains("NEVER invent approximate counts"));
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

    #[test]
    fn test_parse_native_tool_call_and_tools_json() {
        let ollama_body = r#"{"message":{"role":"assistant","content":"","tool_calls":[{"function":{"name":"fs.read","arguments":{"path":"index.html"}}}]}}"#;
        let call = parse_native_tool_call(ollama_body).expect("should parse native tool call");
        assert_eq!(call.tool, "fs.read");
        assert_eq!(call.args_json, r#"{"path":"index.html"}"#);

        let ws_tools = build_ollama_tools_json(true);
        assert!(ws_tools.contains("fs.list"));
        assert!(ws_tools.contains("fs.read"));
        assert!(ws_tools.contains("fs.write"));
        assert!(ws_tools.contains("fs.append"));
        assert!(ws_tools.contains("fs.edit"));
        assert!(!build_ollama_tools_json(false).contains("fs.list"));
    }

    #[test]
    fn test_parse_all_native_tool_calls_multi() {
        let ollama_body = r#"{"message":{"role":"assistant","content":"","tool_calls":[{"function":{"name":"fs.read","arguments":{"path":"app.js"}}},{"function":{"name":"fs.edit","arguments":{"path":"app.js","target":"const x = { a: 1 };","replacement":"const x = { a: 2, b: \"}\" };"}}}]}}"#;
        let calls = parse_all_native_tool_calls(ollama_body);
        assert_eq!(calls.len(), 2, "expected 2 tool calls, got: {calls:?}");
        assert_eq!(calls[0].tool, "fs.read");
        assert_eq!(calls[0].args_json, r#"{"path":"app.js"}"#);
        assert_eq!(calls[1].tool, "fs.edit");
        assert!(calls[1].args_json.contains(r#""target":"const x = { a: 1 };""#));
        assert!(calls[1].args_json.contains(r#""replacement":"const x = { a: 2, b: \"}\" };""#));
    }

    #[test]
    fn test_agent_message_json_serialization() {
        let raw_tc = r#"[{"function":{"name":"fs.read","arguments":{"path":"index.html"}}}]"#;
        let assistant_msg = AgentMessage {
            role: "assistant".into(),
            content: String::new(),
            tool_calls_json: Some(raw_tc.to_string()),
            tool_name: None,
        };
        assert_eq!(
            assistant_msg.to_json(),
            format!(r#"{{"role":"assistant","content":"","tool_calls":{raw_tc}}}"#)
        );

        let tool_msg = AgentMessage {
            role: "tool".into(),
            content: r#"{"ok":true}"#.into(),
            tool_calls_json: None,
            tool_name: Some("fs.read".into()),
        };
        assert_eq!(
            tool_msg.to_json(),
            r#"{"role":"tool","content":"{\"ok\":true}","tool_name":"fs.read"}"#
        );
    }

    #[test]
    fn test_parse_http_response_plain_and_error() {
        let ok_raw = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"message\":{\"content\":\"hi\"}}";
        let (status, body) = parse_http_response(ok_raw);
        assert_eq!(status, 200);
        assert_eq!(body, r#"{"message":{"content":"hi"}}"#);

        let err_raw = "HTTP/1.1 500 Internal Server Error\r\nContent-Type: application/json\r\n\r\n{\"error\":\"model crashed\"}";
        let (status, body) = parse_http_response(err_raw);
        assert_eq!(status, 500);
        assert_eq!(extract_json_string(&body, "error").as_deref(), Some("model crashed"));
    }

    #[test]
    fn test_parse_http_response_chunked() {
        let chunked = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n7\r\n{\"ok\":t\r\n4\r\nrue}\r\n0\r\n\r\n";
        let (status, body) = parse_http_response(chunked);
        assert_eq!(status, 200);
        assert_eq!(body, r#"{"ok":true}"#);
    }

    #[test]
    fn test_thinking_only_turn_and_recovery_helpers() {
        let turn = OllamaTurn {
            content: String::new(),
            thinking: Some("Created dashboard file.".into()),
            native_tool_calls: Vec::new(),
            raw_tool_calls_json: None,
            done_reason: Some("length".into()),
        };
        assert!(turn.content.is_empty());
        assert_eq!(turn.thinking.as_deref(), Some("Created dashboard file."));
        assert_eq!(turn.done_reason.as_deref(), Some("length"));

        assert!(is_transient_ollama_error("Ollama HTTP 503: overloaded"));
        assert!(is_transient_ollama_error("failed reading Ollama response: timed out"));
        assert!(is_transient_ollama_error("empty Ollama reply (done_reason=length)"));
        assert!(!is_transient_ollama_error("Blocked non-loopback Ollama host: example.com"));
        assert!(!is_transient_ollama_error("failed connecting to Ollama: Connection refused"));

        let summary = build_partial_summary(
            4,
            &["policies-visual/policies-dashboard.html".into()],
            "Ollama HTTP 500: boom",
        );
        assert!(summary.contains("completed 4 tool actions"));
        assert!(summary.contains("policies-visual/policies-dashboard.html"));
        assert!(summary.contains("Ollama HTTP 500: boom"));

        let long_err = "x".repeat(300);
        let short = truncate_error_summary(&long_err, 50);
        assert_eq!(short.chars().count(), 50);
        assert!(short.ends_with("..."));
    }
}
