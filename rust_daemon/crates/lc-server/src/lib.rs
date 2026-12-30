//! Sovereign HTTP/1.1 + SSE daemon server (`lc-server`).
//!
//! Built strictly on Rust `std` and local workspace crates with zero external dependencies.

pub mod agent;
pub mod auth;
pub mod memory;
pub mod routes;
pub mod workspace;

use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::net::TcpListener;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;

use lc_audit::AuditChain;
use lc_core::LcError;
use lc_router::{HardwareProfile, ModelRouter};
use lc_sovereignty::EgressCounter;

pub use agent::{handle_agent_run, parse_tool_call, ParsedToolCall};
pub use auth::{
    base64url_decode, base64url_encode, constant_time_eq, extract_json_bool, extract_json_string,
    extract_json_u64, hash_password, hmac_sha256, issue_jwt, issue_jwt_with_jti,
    pbkdf2_hmac_sha256, role_from_str, role_to_str, verify_jwt, verify_password, JwtClaims,
    RevocationList, StoredUser, UserStore,
};
pub use memory::{
    compact_conversation_messages, compute_utilization_pct, derive_title, estimate_messages_tokens,
    format_pinned_facts_system, normalize_category, sanitize_id, tier_str, CompactionReport,
    ConversationMeta, MemoryFact, MemoryStore, StoredConversation, MAX_FACT_CHARS, MAX_TITLE_CHARS,
};
pub use routes::{
    format_iso8601_utc, handle_stream_chat, http_error_status, parse_http_request, route_request,
    HttpRequest, HttpResponse, OcrJobRecord, TaskRecord, MAX_HTTP_BODY_BYTES,
};

/// Single turn stored in an in-memory multi-turn conversation.
#[derive(Debug, Clone)]
pub struct ChatMessage {
    pub role: String,
    pub content: String,
}

/// Shared runtime state held by the sovereign HTTP daemon.
#[derive(Debug)]
pub struct AppState {
    pub router: ModelRouter,
    pub audit: AuditChain,
    pub audit_path: Option<PathBuf>,
    pub audit_write_error: Option<String>,
    pub user_store: UserStore,
    pub revocations: RevocationList,
    pub dev_auth: bool,
    pub egress: EgressCounter,
    pub jwt_secret: Vec<u8>,
    pub tasks: Vec<TaskRecord>,
    pub conversations: HashMap<String, Vec<ChatMessage>>,
    pub conversation_meta: HashMap<String, ConversationMeta>,
    pub memory_facts: Vec<MemoryFact>,
    pub memory_store: MemoryStore,
    pub next_fact_seq: u64,
    pub default_budget_tokens: usize,
    pub cancelled_tasks: HashSet<String>,
    pub cancel_flags: HashMap<String, Arc<AtomicBool>>,
    pub ocr_jobs: Arc<Mutex<HashMap<String, OcrJobRecord>>>,
    pub ocr_heavy_in_flight: Arc<AtomicBool>,
    pub undo_paths: HashMap<String, Vec<PathBuf>>,
    pub workspace_root: Option<PathBuf>,
    pub workspace_backups: Vec<workspace::WorkspaceBackup>,
    pub next_task_seq: u64,
}

fn derive_budget_tokens(profile: &HardwareProfile) -> usize {
    profile
        .model_for(lc_router::ModelRole::Planner)
        .or_else(|| profile.model_for(lc_router::ModelRole::Coder))
        .and_then(|spec| spec.context_limit)
        .map(|c| c as usize)
        .filter(|&c| c > 0)
        .unwrap_or(16_384)
}

fn next_fact_seq_from(facts: &[MemoryFact]) -> u64 {
    facts
        .iter()
        .filter_map(|f| {
            f.id.rsplit(['-', '_'])
                .next()
                .and_then(|suffix| suffix.parse::<u64>().ok())
        })
        .max()
        .map(|m| m.saturating_add(1))
        .unwrap_or(1)
}

/// Combines optional `[PINNED_MEMORY]` and `[CHECKPOINT_SUMMARY]` blocks for system injection.
pub fn format_memory_system_prefix(pinned: Option<&str>, summary: &str) -> Option<String> {
    let summary_trimmed = summary.trim();
    match (pinned, summary_trimmed.is_empty()) {
        (Some(p), false) => Some(format!("{p}\n\n[CHECKPOINT_SUMMARY]\n{summary_trimmed}")),
        (Some(p), true) => Some(p.to_string()),
        (None, false) => Some(format!("[CHECKPOINT_SUMMARY]\n{summary_trimmed}")),
        (None, true) => None,
    }
}

impl AppState {
    /// Creates a new in-memory [`AppState`] initialized with `profile` and `jwt_secret`.
    /// Note: defaults `dev_auth: true` for isolated in-memory unit tests; `main.rs` explicitly
    /// enforces `LC_DEV_AUTH=0` default via [`Self::with_stage1_storage`].
    pub fn new(profile: HardwareProfile, jwt_secret: Vec<u8>) -> Self {
        let default_budget_tokens = derive_budget_tokens(&profile);
        Self {
            router: ModelRouter::new(profile),
            audit: AuditChain::new(),
            audit_path: None,
            audit_write_error: None,
            user_store: UserStore::in_memory(),
            revocations: RevocationList::in_memory(),
            dev_auth: true,
            egress: EgressCounter::new(),
            jwt_secret,
            tasks: Vec::new(),
            conversations: HashMap::new(),
            conversation_meta: HashMap::new(),
            memory_facts: Vec::new(),
            memory_store: MemoryStore::in_memory(),
            next_fact_seq: 1,
            default_budget_tokens,
            cancelled_tasks: HashSet::new(),
            cancel_flags: HashMap::new(),
            ocr_jobs: Arc::new(Mutex::new(HashMap::new())),
            ocr_heavy_in_flight: Arc::new(AtomicBool::new(false)),
            undo_paths: HashMap::new(),
            workspace_root: None,
            workspace_backups: Vec::new(),
            next_task_seq: 1,
        }
    }

    /// Creates a persistent [`AppState`] with durable audit JSONL, user store, JWT revocation
    /// list, and memory store. Fails closed if the audit chain is tampered or malformed.
    pub fn with_stage1_storage(
        profile: HardwareProfile,
        jwt_secret: Vec<u8>,
        memory_dir: PathBuf,
        audit_path: PathBuf,
        auth_dir: PathBuf,
        dev_auth: bool,
    ) -> Result<Self, LcError> {
        let audit = AuditChain::load_or_create(&audit_path)?;
        let user_store = UserStore::load_or_create(auth_dir.join("users.json"))?;
        let revocations = RevocationList::load_or_create(auth_dir.join("revoked_jtis.json"))?;
        let mut state = Self::with_memory_dir(profile, jwt_secret, memory_dir);
        state.audit = audit;
        state.audit_path = Some(audit_path);
        state.user_store = user_store;
        state.revocations = revocations;
        state.dev_auth = dev_auth;
        Ok(state)
    }

    /// Appends an audit event in memory and flushes it atomically to JSONL when configured.
    ///
    /// Tracks persistence failures in [`Self::audit_write_error`] so `/api/health`,
    /// `/api/audit/events`, and `/api/compliance/report` surface disk write errors instead
    /// of silently swallowing them.
    pub fn append_audit(
        &mut self,
        ctx: &lc_core::TraceContext,
        timestamp_ms: u64,
        event_type: impl Into<String>,
        payload: impl Into<String>,
    ) {
        if let Some(path) = self.audit_path.clone() {
            match self
                .audit
                .append_persisted(ctx, timestamp_ms, event_type, payload, &path)
            {
                Ok(_) => {
                    self.audit_write_error = None;
                }
                Err(e) => {
                    let msg = format!(
                        "failed persisting audit record to '{}': {e}",
                        path.display()
                    );
                    eprintln!("ERROR: {msg}");
                    self.audit_write_error = Some(msg);
                }
            }
        } else {
            self.audit.append(ctx, timestamp_ms, event_type, payload);
        }
    }

    /// Returns the most recent audit persistence error, if any.
    pub fn audit_write_error(&self) -> Option<&str> {
        self.audit_write_error.as_deref()
    }

    /// Creates a persistent [`AppState`] backed by `dir`, loading stored conversations and facts.
    pub fn with_memory_dir(profile: HardwareProfile, jwt_secret: Vec<u8>, dir: PathBuf) -> Self {
        let mut state = Self::new(profile, jwt_secret);
        let store = match MemoryStore::open(dir.clone()) {
            Ok(s) => s,
            Err(e) => {
                eprintln!(
                    "WARN: failed opening memory dir '{}': {e}; continuing in-memory",
                    dir.display()
                );
                return state;
            }
        };
        let (loaded_convs, loaded_facts) = store.load_all();
        for (id, conv) in loaded_convs {
            state.conversation_meta.insert(id.clone(), conv.meta);
            state.conversations.insert(id, conv.messages);
        }
        state.next_fact_seq = next_fact_seq_from(&loaded_facts);
        state.memory_facts = loaded_facts;
        state.memory_store = store;
        state
    }

    /// Builds compacted conversation history, updated summary, pinned facts block, and report.
    pub fn build_context_for_prompt(
        &self,
        conversation_id: &str,
        _new_prompt: &str,
        keep_tail: usize,
    ) -> (Vec<ChatMessage>, String, Option<String>, CompactionReport) {
        let history = self
            .conversations
            .get(conversation_id)
            .cloned()
            .unwrap_or_default();
        let existing_summary = self
            .conversation_meta
            .get(conversation_id)
            .map(|m| m.summary.as_str())
            .unwrap_or("");
        let (kept, updated_summary, report) = compact_conversation_messages(
            &history,
            existing_summary,
            self.default_budget_tokens,
            keep_tail,
        );
        let pinned = format_pinned_facts_system(&self.memory_facts);
        (kept, updated_summary, pinned, report)
    }

    /// Appends a completed user/assistant turn and atomically persists the conversation.
    pub fn record_exchange(
        &mut self,
        conversation_id: &str,
        user_prompt: &str,
        assistant_reply: &str,
        summary: Option<&str>,
        compaction_tier: Option<&str>,
        now_ms: u64,
    ) -> Result<StoredConversation, LcError> {
        let safe_id = sanitize_id(conversation_id)?;
        let entry = self.conversations.entry(safe_id.clone()).or_default();
        entry.push(ChatMessage {
            role: "user".into(),
            content: user_prompt.to_string(),
        });
        entry.push(ChatMessage {
            role: "assistant".into(),
            content: assistant_reply.to_string(),
        });
        let messages = entry.clone();

        let meta = self
            .conversation_meta
            .entry(safe_id.clone())
            .or_insert_with(|| ConversationMeta {
                id: safe_id.clone(),
                title: derive_title(&messages),
                summary: String::new(),
                compaction_tier: "none".into(),
                updated_at_ms: now_ms,
                created_at_ms: now_ms,
            });
        if meta.title.trim().is_empty() || meta.title == "New chat" {
            meta.title = derive_title(&messages);
        }
        if let Some(s) = summary {
            meta.summary = s.to_string();
        }
        if let Some(t) = compaction_tier {
            meta.compaction_tier = t.to_string();
        }
        meta.updated_at_ms = now_ms;

        let stored = StoredConversation {
            meta: meta.clone(),
            messages,
        };
        self.memory_store.save_conversation(&stored)?;
        Ok(stored)
    }

    /// Runs 3-tier compaction over a stored conversation and persists the compacted state.
    pub fn compact_conversation_by_id(
        &mut self,
        conversation_id: &str,
        keep_tail: usize,
        now_ms: u64,
    ) -> Result<(StoredConversation, CompactionReport), LcError> {
        let safe_id = sanitize_id(conversation_id)?;
        let messages = match self.conversations.get(&safe_id) {
            Some(m) => m.clone(),
            None => return Err(LcError::InvalidInput("conversation not found".into())),
        };
        let existing_summary = self
            .conversation_meta
            .get(&safe_id)
            .map(|m| m.summary.clone())
            .unwrap_or_default();

        let (kept, updated_summary, report) = compact_conversation_messages(
            &messages,
            &existing_summary,
            self.default_budget_tokens,
            keep_tail,
        );

        self.conversations.insert(safe_id.clone(), kept.clone());
        let meta = self
            .conversation_meta
            .entry(safe_id.clone())
            .or_insert_with(|| ConversationMeta {
                id: safe_id.clone(),
                title: derive_title(&kept),
                summary: String::new(),
                compaction_tier: "none".into(),
                updated_at_ms: now_ms,
                created_at_ms: now_ms,
            });
        meta.summary = updated_summary;
        meta.compaction_tier = report.tier.clone();
        meta.updated_at_ms = now_ms;

        let stored = StoredConversation {
            meta: meta.clone(),
            messages: kept,
        };
        self.memory_store.save_conversation(&stored)?;
        Ok((stored, report))
    }

    /// Renames a stored conversation and persists the updated metadata.
    pub fn rename_conversation(
        &mut self,
        conversation_id: &str,
        title: &str,
        now_ms: u64,
    ) -> Result<Option<ConversationMeta>, LcError> {
        let safe_id = sanitize_id(conversation_id)?;
        let trimmed = title.trim();
        if trimmed.is_empty() {
            return Err(LcError::InvalidInput("title must not be empty".into()));
        }
        let messages = match self.conversations.get(&safe_id) {
            Some(m) => m.clone(),
            None => return Ok(None),
        };
        let clean_title: String = trimmed
            .replace(['\r', '\n'], " ")
            .chars()
            .take(MAX_TITLE_CHARS)
            .collect();
        let meta = self
            .conversation_meta
            .entry(safe_id.clone())
            .or_insert_with(|| ConversationMeta {
                id: safe_id.clone(),
                title: clean_title.clone(),
                summary: String::new(),
                compaction_tier: "none".into(),
                updated_at_ms: now_ms,
                created_at_ms: now_ms,
            });
        meta.title = clean_title;
        meta.updated_at_ms = now_ms;

        let stored = StoredConversation {
            meta: meta.clone(),
            messages,
        };
        self.memory_store.save_conversation(&stored)?;
        Ok(Some(meta.clone()))
    }

    /// Deletes a conversation from RAM and disk. Returns `true` if it existed.
    pub fn delete_conversation_by_id(&mut self, conversation_id: &str) -> Result<bool, LcError> {
        let safe_id = sanitize_id(conversation_id)?;
        let existed_msgs = self.conversations.remove(&safe_id).is_some();
        let existed_meta = self.conversation_meta.remove(&safe_id).is_some();
        self.memory_store.delete_conversation(&safe_id)?;
        Ok(existed_msgs || existed_meta)
    }

    /// Validates, appends, and atomically persists a pinned memory fact.
    pub fn add_memory_fact(
        &mut self,
        content: &str,
        category: Option<&str>,
        now_ms: u64,
    ) -> Result<MemoryFact, LcError> {
        let trimmed = content.trim();
        if trimmed.is_empty() {
            return Err(LcError::InvalidInput("fact content must not be empty".into()));
        }
        if trimmed.chars().count() > MAX_FACT_CHARS {
            return Err(LcError::InvalidInput(format!(
                "fact content exceeds maximum length of {MAX_FACT_CHARS} chars"
            )));
        }
        let cat = normalize_category(category)?;
        let seq = self.next_fact_seq;
        self.next_fact_seq = self.next_fact_seq.saturating_add(1);
        let fact = MemoryFact {
            id: format!("fact-{seq}"),
            content: trimmed.to_string(),
            category: cat,
            created_at_ms: now_ms,
        };
        self.memory_facts.push(fact.clone());
        self.memory_store.save_facts(&self.memory_facts)?;
        Ok(fact)
    }

    /// Deletes a pinned memory fact by ID and persists the remaining facts.
    pub fn delete_memory_fact(&mut self, fact_id: &str) -> Result<bool, LcError> {
        let safe_id = sanitize_id(fact_id)?;
        let before = self.memory_facts.len();
        self.memory_facts.retain(|f| f.id != safe_id);
        let deleted = self.memory_facts.len() < before;
        if deleted {
            self.memory_store.save_facts(&self.memory_facts)?;
        }
        Ok(deleted)
    }

    /// Registers a lock-free cancellation flag for `task_id` and returns a handle to it.
    pub fn register_cancel_flag(&mut self, task_id: &str) -> Arc<AtomicBool> {
        let already_cancelled = self.cancelled_tasks.contains(task_id);
        let flag = Arc::new(AtomicBool::new(already_cancelled));
        self.cancel_flags
            .insert(task_id.to_string(), Arc::clone(&flag));
        flag
    }

    /// Marks `task_id` as cancelled in both the legacy set and its lock-free atomic flag.
    pub fn mark_task_cancelled(&mut self, task_id: &str) {
        self.cancelled_tasks.insert(task_id.to_string());
        if let Some(flag) = self.cancel_flags.get(task_id) {
            flag.store(true, Ordering::Relaxed);
        }
    }

    /// Removes the lock-free cancellation flag associated with `task_id`.
    pub fn remove_cancel_flag(&mut self, task_id: &str) {
        self.cancel_flags.remove(task_id);
    }
}

/// Returns the configured Ollama `keep_alive` value from `LC_OLLAMA_KEEP_ALIVE` or `"30m"`.
pub fn ollama_keep_alive() -> String {
    std::env::var("LC_OLLAMA_KEEP_ALIVE")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "30m".to_string())
}

/// Resolves the effective `num_ctx` window for an Ollama request, capped at 24576.
pub fn effective_num_ctx(context_limit: Option<u32>, profile_id: &str) -> u32 {
    if let Some(v) = context_limit {
        if v > 0 {
            return v.min(24576);
        }
    }
    if profile_id == "cuda-8gb" {
        8192
    } else {
        16384
    }
}

/// Accepts and serves HTTP/1.1 connections on `listener`.
///
/// When `max_connections` is `Some(n)`, stops cleanly after handling `n` connections.
/// When `None`, runs indefinitely (handling streaming requests concurrently so cancel works).
pub fn serve_listener(
    listener: TcpListener,
    state: Arc<Mutex<AppState>>,
    max_connections: Option<usize>,
) -> Result<(), LcError> {
    let mut handled: usize = 0;

    for incoming in listener.incoming() {
        let mut stream = incoming
            .map_err(|e| LcError::Io(format!("failed accepting connection: {e}")))?;

        if max_connections.is_none() {
            let state_clone = Arc::clone(&state);
            thread::spawn(move || {
                match parse_http_request(&mut stream) {
                    Ok(Some(req)) if req.method == "POST" && req.path == "/api/chat/stream" => {
                        handle_stream_chat(&state_clone, &req, &mut stream);
                    }
                    Ok(Some(req)) if req.method == "POST" && req.path == "/api/agent/run" => {
                        handle_agent_run(&state_clone, &req, &mut stream);
                    }
                    Ok(Some(req)) => {
                        let response = route_request(&state_clone, &req);
                        let _ = stream.write_all(&response.to_http_bytes());
                        let _ = stream.flush();
                    }
                    Ok(None) => {}
                    Err(e) => {
                        let status = http_error_status(&e);
                        let response = HttpResponse::error_json(status, &e.to_string());
                        let _ = stream.write_all(&response.to_http_bytes());
                        let _ = stream.flush();
                    }
                }
            });
            continue;
        }

        let response = match parse_http_request(&mut stream) {
            Ok(Some(req)) if req.method == "POST" && req.path == "/api/chat/stream" => {
                handle_stream_chat(&state, &req, &mut stream);
                handled += 1;
                if let Some(limit) = max_connections {
                    if handled >= limit {
                        break;
                    }
                }
                continue;
            }
            Ok(Some(req)) if req.method == "POST" && req.path == "/api/agent/run" => {
                handle_agent_run(&state, &req, &mut stream);
                handled += 1;
                if let Some(limit) = max_connections {
                    if handled >= limit {
                        break;
                    }
                }
                continue;
            }
            Ok(Some(req)) => route_request(&state, &req),
            Ok(None) => {
                handled += 1;
                if let Some(limit) = max_connections {
                    if handled >= limit {
                        break;
                    }
                }
                continue;
            }
            Err(e) => HttpResponse::error_json(http_error_status(&e), &e.to_string()),
        };

        let _ = stream.write_all(&response.to_http_bytes());
        let _ = stream.flush();

        handled += 1;
        if let Some(limit) = max_connections {
            if handled >= limit {
                break;
            }
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use lc_policy::Role;
    use lc_router::load_hardware_profile;
    use std::io::Read;
    use std::net::TcpStream;
    use std::path::PathBuf;
    use std::thread;

    const TEST_JWT_SECRET: &[u8] = b"ephemeral-unit-test-signing-key";

    fn metal_profile() -> HardwareProfile {
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../../config/profiles/metal-24gb.yaml");
        load_hardware_profile(&path).expect("metal-24gb profile should load")
    }

    fn send_http(
        addr: std::net::SocketAddr,
        method: &str,
        path: &str,
        bearer: Option<&str>,
        body: &str,
    ) -> (u16, String) {
        let mut stream = TcpStream::connect(addr).expect("connect to test server");
        let auth_header = match bearer {
            Some(tok) => format!("Authorization: Bearer {tok}\r\n"),
            None => String::new(),
        };
        let req = format!(
            "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: {}\r\n{auth_header}Connection: close\r\n\r\n{body}",
            body.len()
        );
        stream.write_all(req.as_bytes()).expect("write request");
        stream.flush().expect("flush request");

        let mut raw = String::new();
        stream.read_to_string(&mut raw).expect("read response");
        let (head, resp_body) = raw.split_once("\r\n\r\n").expect("split HTTP response");
        let status_line = head.lines().next().expect("status line");
        let status: u16 = status_line
            .split_whitespace()
            .nth(1)
            .expect("status code token")
            .parse()
            .expect("numeric status code");
        (status, resp_body.to_string())
    }

    #[test]
    fn test_jwt_issue_verify_and_rejections() {
        let claims = JwtClaims::new("alice", Role::Admin, 2_000_000_000);
        let token = issue_jwt(&claims, TEST_JWT_SECRET).expect("issue valid jwt");
        let verified = verify_jwt(&token, TEST_JWT_SECRET, 1_999_999_000).expect("verify ok");
        assert_eq!(verified.sub, claims.sub);
        assert_eq!(verified.role, claims.role);
        assert_eq!(verified.exp_unix_s, claims.exp_unix_s);
        assert!(!verified.jti.is_empty());

        // Empty secret rejected.
        assert!(matches!(
            issue_jwt(&claims, b""),
            Err(LcError::InvalidInput(_))
        ));

        // Wrong secret rejected.
        assert!(matches!(
            verify_jwt(&token, b"wrong-key", 1_999_999_000),
            Err(LcError::PolicyDenied(_))
        ));

        // Expired token rejected.
        assert!(matches!(
            verify_jwt(&token, TEST_JWT_SECRET, 2_000_000_000),
            Err(LcError::PolicyDenied(_))
        ));

        // Tampered payload rejected.
        let mut parts = token.split('.');
        let h = parts.next().expect("header");
        let _p = parts.next().expect("payload");
        let s = parts.next().expect("sig");
        let forged_payload = base64url_encode(b"{\"sub\":\"mallory\",\"role\":\"admin\",\"exp\":2000000000}");
        let tampered = format!("{h}.{forged_payload}.{s}");
        assert!(matches!(
            verify_jwt(&tampered, TEST_JWT_SECRET, 1_999_999_000),
            Err(LcError::PolicyDenied(_))
        ));
    }

    #[test]
    fn test_end_to_end_http_server_routes_and_rbac() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind ephemeral port");
        let addr = listener.local_addr().expect("local addr");
        let state = Arc::new(Mutex::new(AppState::new(
            metal_profile(),
            TEST_JWT_SECRET.to_vec(),
        )));
        let server_state = Arc::clone(&state);

        // Total requests in this test: 13
        let handle = thread::spawn(move || {
            serve_listener(listener, server_state, Some(13)).expect("serve loop");
        });

        // 1. Health check
        let (st, body) = send_http(addr, "GET", "/api/health", None, "");
        assert_eq!(st, 200);
        assert!(body.contains("\"status\":\"ok\""));
        assert!(body.contains("\"profile_id\":\"metal-24gb\""));
        assert!(body.contains("\"external_calls\":0"));

        // 2. Login admin, engineer, reviewer
        let (st, admin_body) = send_http(
            addr,
            "POST",
            "/api/auth/login",
            None,
            "{\"username\":\"a\",\"role\":\"admin\"}",
        );
        assert_eq!(st, 200);
        let admin_tok = extract_json_string(&admin_body, "token").expect("admin token");

        let (st, eng_body) = send_http(
            addr,
            "POST",
            "/api/auth/login",
            None,
            "{\"username\":\"e\",\"role\":\"engineer\"}",
        );
        assert_eq!(st, 200);
        let eng_tok = extract_json_string(&eng_body, "token").expect("eng token");

        let (st, rev_body) = send_http(
            addr,
            "POST",
            "/api/auth/login",
            None,
            "{\"username\":\"r\",\"role\":\"reviewer\"}",
        );
        assert_eq!(st, 200);
        let rev_tok = extract_json_string(&rev_body, "token").expect("rev token");

        // 5. Invalid role rejected
        let (st, _) = send_http(
            addr,
            "POST",
            "/api/auth/login",
            None,
            "{\"username\":\"x\",\"role\":\"superuser\"}",
        );
        assert_eq!(st, 400);

        // 6. Coding prompt -> coder model (swap_count = 0)
        let (st, t1_body) = send_http(
            addr,
            "POST",
            "/api/tasks",
            Some(&eng_tok),
            "{\"prompt\":\"Write a python script to debug xlsx formula\"}",
        );
        assert_eq!(st, 201);
        assert_eq!(extract_json_string(&t1_body, "role").as_deref(), Some("coder"));
        assert_eq!(extract_json_u64(&t1_body, "swap_count"), Some(0));
        let task1_id = extract_json_string(&t1_body, "task_id").expect("task1 id");

        // 7. Planning prompt -> planner model (swap_count = 1 on metal-24gb)
        let (st, t2_body) = send_http(
            addr,
            "POST",
            "/api/tasks",
            Some(&eng_tok),
            "{\"prompt\":\"Draft an SOP safety checklist for pump maintenance\"}",
        );
        assert_eq!(st, 201);
        assert_eq!(extract_json_string(&t2_body, "role").as_deref(), Some("planner"));
        assert_eq!(extract_json_u64(&t2_body, "swap_count"), Some(0));

        // 8. Approve task 1
        let (st, app_body) = send_http(
            addr,
            "POST",
            &format!("/api/tasks/{task1_id}/approve"),
            Some(&eng_tok),
            "{\"approved\":true}",
        );
        assert_eq!(st, 200);
        assert_eq!(
            extract_json_string(&app_body, "state").as_deref(),
            Some("EXECUTING")
        );

        // 9. SSE events for task 1
        let (st, sse_body) = send_http(
            addr,
            "GET",
            &format!("/api/tasks/{task1_id}/events"),
            Some(&eng_tok),
            "",
        );
        assert_eq!(st, 200);
        assert!(sse_body.contains("data: "));
        assert!(sse_body.contains("\"event\":\"model_selected\""));
        assert!(sse_body.contains("\"event\":\"egress_snapshot\""));
        assert!(sse_body.contains("\"external_calls\":0"));

        // 10. Audit RBAC: unauthenticated -> 401
        let (st, _) = send_http(addr, "GET", "/api/audit/events", None, "");
        assert_eq!(st, 401);

        // 11. Audit RBAC: engineer -> 403
        let (st, _) = send_http(addr, "GET", "/api/audit/events", Some(&eng_tok), "");
        assert_eq!(st, 403);

        // 12. Audit RBAC: admin -> 200 valid:true
        let (st, audit_admin) = send_http(addr, "GET", "/api/audit/events", Some(&admin_tok), "");
        assert_eq!(st, 200);
        assert!(audit_admin.contains("\"valid\":true"));

        // 13. Network status -> zero_egress:true (also check reviewer via direct route call)
        let (st, net_body) = send_http(addr, "GET", "/api/network/status", None, "");
        assert_eq!(st, 200);
        assert!(net_body.contains("\"external_calls\":0"));
        assert!(net_body.contains("\"zero_egress\":true"));

        handle.join().expect("server thread join");

        // Verify reviewer also receives 200 valid:true on audit endpoint.
        let rev_req = HttpRequest {
            method: "GET".into(),
            path: "/api/audit/events".into(),
            query: String::new(),
            headers: vec![("Authorization".into(), format!("Bearer {rev_tok}"))],
            body: String::new(),
        };
        let rev_resp = route_request(&state, &rev_req);
        assert_eq!(rev_resp.status, 200);
        assert!(rev_resp.body.contains("\"valid\":true"));
    }

    #[test]
    fn test_artifacts_traversal_and_cancel() {
        let state = Arc::new(Mutex::new(AppState::new(
            metal_profile(),
            TEST_JWT_SECRET.to_vec(),
        )));
        let now_s = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs();
        let tok = issue_jwt(
            &JwtClaims::new("alice", Role::Admin, now_s + 3600),
            TEST_JWT_SECRET,
        )
        .expect("issue jwt");

        // Traversal rejected with 403.
        let bad = HttpRequest {
            method: "GET".into(),
            path: "/api/artifacts/download".into(),
            query: "path=../../etc/passwd".into(),
            headers: vec![("Authorization".into(), format!("Bearer {tok}"))],
            body: String::new(),
        };
        assert_eq!(route_request(&state, &bad).status, 403);

        // Cancel records task id.
        let cancel = HttpRequest {
            method: "POST".into(),
            path: "/api/tasks/task-99/cancel".into(),
            query: String::new(),
            headers: vec![("Authorization".into(), format!("Bearer {tok}"))],
            body: String::new(),
        };
        let resp = route_request(&state, &cancel);
        assert_eq!(resp.status, 200);
        assert!(resp.body.contains("\"cancelled\":true"));
    }

    #[test]
    fn test_compliance_report_rbac_and_seal() {
        let state = Arc::new(Mutex::new(AppState::new(
            metal_profile(),
            TEST_JWT_SECRET.to_vec(),
        )));
        let now_s = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs();
        let eng_tok = issue_jwt(
            &JwtClaims::new("bob", Role::Engineer, now_s + 3600),
            TEST_JWT_SECRET,
        )
        .unwrap();
        let adm_tok = issue_jwt(
            &JwtClaims::new("alice", Role::Admin, now_s + 3600),
            TEST_JWT_SECRET,
        )
        .unwrap();

        // Unauthenticated -> 401
        let unauth = HttpRequest {
            method: "GET".into(),
            path: "/api/compliance/report".into(),
            query: String::new(),
            headers: vec![],
            body: String::new(),
        };
        assert_eq!(route_request(&state, &unauth).status, 401);

        // Engineer -> 403
        let eng = HttpRequest {
            method: "GET".into(),
            path: "/api/compliance/report".into(),
            query: String::new(),
            headers: vec![("Authorization".into(), format!("Bearer {eng_tok}"))],
            body: String::new(),
        };
        assert_eq!(route_request(&state, &eng).status, 403);

        // Admin -> 200 with zero_egress & report_sha256
        let adm = HttpRequest {
            method: "GET".into(),
            path: "/api/compliance/report".into(),
            query: String::new(),
            headers: vec![("Authorization".into(), format!("Bearer {adm_tok}"))],
            body: String::new(),
        };
        let resp = route_request(&state, &adm);
        assert_eq!(resp.status, 200);
        assert!(resp.body.contains("\"zero_egress\":true"));
        assert!(resp.body.contains("\"report_sha256\""));
    }

    #[test]
    fn test_worker_rpc_bridge_and_rbac() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind ephemeral port");
        let addr = listener.local_addr().expect("local addr");
        let state = Arc::new(Mutex::new(AppState::new(
            metal_profile(),
            TEST_JWT_SECRET.to_vec(),
        )));
        let server_state = Arc::clone(&state);

        // Total requests in this test: 6
        let handle = thread::spawn(move || {
            serve_listener(listener, server_state, Some(6)).expect("serve loop");
        });

        // 1. Login engineer
        let (st, eng_body) = send_http(
            addr,
            "POST",
            "/api/auth/login",
            None,
            "{\"username\":\"eng\",\"role\":\"engineer\"}",
        );
        assert_eq!(st, 200);
        let eng_tok = extract_json_string(&eng_body, "token").expect("eng token");

        // 2. Login reviewer
        let (st, rev_body) = send_http(
            addr,
            "POST",
            "/api/auth/login",
            None,
            "{\"username\":\"rev\",\"role\":\"reviewer\"}",
        );
        assert_eq!(st, 200);
        let rev_tok = extract_json_string(&rev_body, "token").expect("rev token");

        // 3. Unauthenticated -> 401
        let (st, _) = send_http(
            addr,
            "POST",
            "/api/workers/run",
            None,
            "{\"trace_id\":\"t1\",\"task_id\":\"k1\",\"worker\":\"ocr\",\"action\":\"plan_pid_tiles\",\"args\":{\"image_width\":2048,\"image_height\":1024}}",
        );
        assert_eq!(st, 401);

        // 4. Reviewer -> 403
        let (st, _) = send_http(
            addr,
            "POST",
            "/api/workers/run",
            Some(&rev_tok),
            "{\"trace_id\":\"t2\",\"task_id\":\"k2\",\"worker\":\"ocr\",\"action\":\"plan_pid_tiles\",\"args\":{\"image_width\":2048,\"image_height\":1024}}",
        );
        assert_eq!(st, 403);

        // 5. Invalid worker -> 400
        let (st, _) = send_http(
            addr,
            "POST",
            "/api/workers/run",
            Some(&eng_tok),
            "{\"trace_id\":\"t3\",\"task_id\":\"k3\",\"worker\":\"bogus\",\"action\":\"noop\",\"args\":{}}",
        );
        assert_eq!(st, 400);

        // 6. Engineer OCR plan_pid_tiles -> 200 ok
        let (st, resp_body) = send_http(
            addr,
            "POST",
            "/api/workers/run",
            Some(&eng_tok),
            "{\"trace_id\":\"tr-bridge-1\",\"task_id\":\"task-bridge-1\",\"worker\":\"ocr\",\"action\":\"plan_pid_tiles\",\"args\":{\"image_width\":2048,\"image_height\":1536,\"tile_size\":1024,\"overlap_ratio\":0.15}}",
        );
        assert_eq!(st, 200, "unexpected worker response: {resp_body}");
        assert_eq!(
            extract_json_string(&resp_body, "status").as_deref(),
            Some("ok")
        );
        assert!(resp_body.contains("\"qa_verified\":true"));
        assert!(resp_body.contains("\"tiles\""));

        handle.join().expect("server thread join");

        // Confirm audit event recorded and chain valid.
        let guard = state.lock().expect("lock state");
        assert!(guard.audit.verify_all().is_ok());
        assert!(guard
            .audit
            .records()
            .iter()
            .any(|rec| rec.event_type == "worker_dispatched"));
    }

    #[test]
    fn test_memory_and_conversation_routes_rbac_and_sse() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let mem_dir = std::env::temp_dir().join(format!(
            "lc_srv_mem_route_test_{}_{nanos}",
            std::process::id()
        ));
        let state = Arc::new(Mutex::new(AppState::with_memory_dir(
            metal_profile(),
            TEST_JWT_SECRET.to_vec(),
            mem_dir.clone(),
        )));

        let now_s = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs();
        let eng_tok = issue_jwt(
            &JwtClaims::new("eng", Role::Engineer, now_s + 3600),
            TEST_JWT_SECRET,
        )
        .unwrap();
        let rev_tok = issue_jwt(
            &JwtClaims::new("rev", Role::Reviewer, now_s + 3600),
            TEST_JWT_SECRET,
        )
        .unwrap();

        let make_req = |method: &str, path: &str, tok: Option<&str>, body: &str| HttpRequest {
            method: method.into(),
            path: path.into(),
            query: String::new(),
            headers: match tok {
                Some(t) => vec![
                    ("Authorization".into(), format!("Bearer {t}")),
                    ("Origin".into(), "http://127.0.0.1:5173".into()),
                ],
                None => vec![("Origin".into(), "http://127.0.0.1:5173".into())],
            },
            body: body.into(),
        };

        // CORS preflight advertises DELETE
        let pre = route_request(&state, &make_req("OPTIONS", "/api/conversations/c1", None, ""));
        assert_eq!(pre.status, 204);
        let pre_wire = String::from_utf8(pre.to_http_bytes()).unwrap();
        assert!(pre_wire.contains("Access-Control-Allow-Methods: GET, POST, DELETE, OPTIONS"));

        // Unauthenticated -> 401
        assert_eq!(route_request(&state, &make_req("GET", "/api/conversations", None, "")).status, 401);
        assert_eq!(route_request(&state, &make_req("GET", "/api/memory/facts", None, "")).status, 401);
        assert_eq!(route_request(&state, &make_req("GET", "/api/memory/stats", None, "")).status, 401);

        // Reviewer can read, but gets 403 on all write/compact/delete routes
        assert_eq!(route_request(&state, &make_req("GET", "/api/conversations", Some(&rev_tok), "")).status, 200);
        assert_eq!(route_request(&state, &make_req("GET", "/api/memory/facts", Some(&rev_tok), "")).status, 200);
        assert_eq!(route_request(&state, &make_req("GET", "/api/memory/stats", Some(&rev_tok), "")).status, 200);
        assert_eq!(
            route_request(
                &state,
                &make_req("POST", "/api/memory/facts", Some(&rev_tok), "{\"content\":\"x\"}")
            )
            .status,
            403
        );
        assert_eq!(
            route_request(&state, &make_req("DELETE", "/api/memory/facts/fact-1", Some(&rev_tok), "")).status,
            403
        );
        assert_eq!(
            route_request(&state, &make_req("POST", "/api/conversations/c1/rename", Some(&rev_tok), "{\"title\":\"t\"}")).status,
            403
        );
        assert_eq!(
            route_request(&state, &make_req("POST", "/api/conversations/c1/compact", Some(&rev_tok), "")).status,
            403
        );
        assert_eq!(
            route_request(&state, &make_req("DELETE", "/api/conversations/c1", Some(&rev_tok), "")).status,
            403
        );

        // Add pinned fact as engineer
        let add_fact = route_request(
            &state,
            &make_req(
                "POST",
                "/api/memory/facts",
                Some(&eng_tok),
                "{\"content\":\"CDU-2 heater tag is H-201\",\"category\":\"equipment\"}",
            ),
        );
        assert_eq!(add_fact.status, 201);
        let fact_id = extract_json_string(&add_fact.body, "id").expect("fact id");
        assert_eq!(extract_json_string(&add_fact.body, "category").as_deref(), Some("equipment"));

        // Stream chat emits memory_status with pinned_facts_count: 1 and persists exchange
        let mut chat_sse = Vec::new();
        handle_stream_chat(
            &state,
            &make_req(
                "POST",
                "/api/chat/stream",
                Some(&eng_tok),
                "{\"prompt\":\"Inspect H-201 burner\",\"conversation_id\":\"conv-mem-1\"}",
            ),
            &mut chat_sse,
        );
        let chat_out = String::from_utf8(chat_sse).unwrap();
        assert!(chat_out.contains("\"event\":\"memory_status\""));
        assert!(chat_out.contains("\"pinned_facts_count\":1"));
        assert!(chat_out.contains("\"conversation_id\":\"conv-mem-1\""));

        // Agent run emits memory_status and persists exchange
        let mut agent_sse = Vec::new();
        handle_agent_run(
            &state,
            &make_req(
                "POST",
                "/api/agent/run",
                Some(&eng_tok),
                "{\"prompt\":\"Verify safety checklist\",\"conversation_id\":\"agent-mem-1\"}",
            ),
            &mut agent_sse,
        );
        let agent_out = String::from_utf8(agent_sse).unwrap();
        assert!(agent_out.contains("\"event\":\"memory_status\""));
        assert!(agent_out.contains("\"pinned_facts_count\":1"));
        assert!(agent_out.contains("\"conversation_id\":\"agent-mem-1\""));

        // List / Get / Rename / Compact / Stats
        let list_resp = route_request(&state, &make_req("GET", "/api/conversations", Some(&eng_tok), ""));
        assert_eq!(list_resp.status, 200);
        assert!(list_resp.body.contains("conv-mem-1"));
        assert!(list_resp.body.contains("agent-mem-1"));

        let get_resp = route_request(&state, &make_req("GET", "/api/conversations/conv-mem-1", Some(&eng_tok), ""));
        assert_eq!(get_resp.status, 200);
        assert!(get_resp.body.contains("Inspect H-201 burner"));

        assert_eq!(
            route_request(&state, &make_req("GET", "/api/conversations/missing-id", Some(&eng_tok), "")).status,
            404
        );
        assert_eq!(
            route_request(&state, &make_req("GET", "/api/conversations/bad..id", Some(&eng_tok), "")).status,
            400
        );

        let ren_resp = route_request(
            &state,
            &make_req("POST", "/api/conversations/conv-mem-1/rename", Some(&eng_tok), "{\"title\":\"H-201 Check\"}"),
        );
        assert_eq!(ren_resp.status, 200);
        assert!(ren_resp.body.contains("\"title\":\"H-201 Check\""));

        let cmp_resp = route_request(
            &state,
            &make_req("POST", "/api/conversations/conv-mem-1/compact", Some(&eng_tok), ""),
        );
        assert_eq!(cmp_resp.status, 200);
        assert!(cmp_resp.body.contains("\"tier\":\"none\""));

        let stats_resp = route_request(&state, &make_req("GET", "/api/memory/stats", Some(&eng_tok), ""));
        assert_eq!(stats_resp.status, 200);
        assert_eq!(extract_json_u64(&stats_resp.body, "conversation_count"), Some(2));
        assert_eq!(extract_json_u64(&stats_resp.body, "fact_count"), Some(1));
        assert!(extract_json_u64(&stats_resp.body, "disk_bytes").unwrap_or(0) > 0);

        // Reload fresh AppState from same dir -> verify persistence
        let reloaded = AppState::with_memory_dir(metal_profile(), TEST_JWT_SECRET.to_vec(), mem_dir.clone());
        assert_eq!(reloaded.conversations.len(), 2);
        assert_eq!(reloaded.conversation_meta.get("conv-mem-1").unwrap().title, "H-201 Check");
        assert_eq!(reloaded.memory_facts.len(), 1);
        assert_eq!(reloaded.next_fact_seq, 2);

        // Delete conversation (DELETE) & fact (POST /delete)
        let del_conv = route_request(&state, &make_req("DELETE", "/api/conversations/conv-mem-1", Some(&eng_tok), ""));
        assert_eq!(del_conv.status, 200);
        assert!(del_conv.body.contains("\"deleted\":true"));

        let del_conv2 = route_request(&state, &make_req("POST", "/api/conversations/agent-mem-1/delete", Some(&eng_tok), ""));
        assert_eq!(del_conv2.status, 200);
        assert!(del_conv2.body.contains("\"deleted\":true"));

        let del_fact = route_request(
            &state,
            &make_req("POST", &format!("/api/memory/facts/{fact_id}/delete"), Some(&eng_tok), ""),
        );
        assert_eq!(del_fact.status, 200);
        assert!(del_fact.body.contains("\"deleted\":true"));

        let _ = std::fs::remove_dir_all(&mem_dir);
    }

    #[test]
    fn test_stage1_hardened_auth_revocation_and_persistent_audit() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("lc_stage1_{}_{nanos}", std::process::id()));
        let mem_dir = root.join("memory");
        let auth_dir = root.join("auth");
        let audit_path = root.join("audit").join("audit.jsonl");

        let mut app = AppState::with_stage1_storage(
            metal_profile(),
            TEST_JWT_SECRET.to_vec(),
            mem_dir.clone(),
            audit_path.clone(),
            auth_dir.clone(),
            false,
        )
        .expect("init stage1 storage");
        app.user_store
            .upsert_user("alice", Role::Admin, "AdminPass#123", 100)
            .expect("seed admin");
        app.user_store
            .upsert_user("bob", Role::Engineer, "EngPass#123", 100)
            .expect("seed engineer");
        let state = Arc::new(Mutex::new(app));

        let make_req = |method: &str, path: &str, tok: Option<&str>, body: &str| HttpRequest {
            method: method.into(),
            path: path.into(),
            query: String::new(),
            headers: tok
                .map(|t| vec![("Authorization".into(), format!("Bearer {t}"))])
                .unwrap_or_default(),
            body: body.into(),
        };

        // Health reports hardened auth and persisted audit.
        let health = route_request(&state, &make_req("GET", "/api/health", None, ""));
        assert_eq!(health.status, 200);
        assert!(health.body.contains("\"dev_auth\":false"));
        assert!(health.body.contains("\"audit_persisted\":true"));

        // Passwordless & wrong-password login fail with 401.
        assert_eq!(
            route_request(
                &state,
                &make_req("POST", "/api/auth/login", None, r#"{"username":"alice","role":"admin"}"#)
            )
            .status,
            401
        );
        assert_eq!(
            route_request(
                &state,
                &make_req(
                    "POST",
                    "/api/auth/login",
                    None,
                    r#"{"username":"alice","password":"wrong","role":"admin"}"#
                )
            )
            .status,
            401
        );

        // Engineer supplying role="admin" still receives server-bound role="engineer".
        let bob_login = route_request(
            &state,
            &make_req(
                "POST",
                "/api/auth/login",
                None,
                r#"{"username":"bob","password":"EngPass#123","role":"admin"}"#,
            ),
        );
        assert_eq!(bob_login.status, 200);
        assert!(bob_login.body.contains("\"role\":\"engineer\""));
        let bob_tok = extract_json_string(&bob_login.body, "token").unwrap();

        // Non-admin cannot create users -> 403.
        assert_eq!(
            route_request(
                &state,
                &make_req(
                    "POST",
                    "/api/auth/users",
                    Some(&bob_tok),
                    r#"{"username":"eve","password":"EvePass#123","role":"admin"}"#
                )
            )
            .status,
            403
        );

        // Admin login + create reviewer user -> 201.
        let alice_login = route_request(
            &state,
            &make_req(
                "POST",
                "/api/auth/login",
                None,
                r#"{"username":"alice","password":"AdminPass#123"}"#,
            ),
        );
        assert_eq!(alice_login.status, 200);
        let alice_tok = extract_json_string(&alice_login.body, "token").unwrap();
        assert_eq!(
            route_request(
                &state,
                &make_req(
                    "POST",
                    "/api/auth/users",
                    Some(&alice_tok),
                    r#"{"username":"carol","password":"CarolPass#123","role":"reviewer"}"#
                )
            )
            .status,
            201
        );

        // Logout revokes token jti -> /api/auth/me returns 401.
        assert_eq!(
            route_request(&state, &make_req("GET", "/api/auth/me", Some(&bob_tok), "")).status,
            200
        );
        assert_eq!(
            route_request(&state, &make_req("POST", "/api/auth/logout", Some(&bob_tok), ""))
                .status,
            200
        );
        assert_eq!(
            route_request(&state, &make_req("GET", "/api/auth/me", Some(&bob_tok), "")).status,
            401
        );

        let expected_events = state.lock().unwrap().audit.records().len();
        assert!(expected_events >= 5);
        drop(state);

        // Restart from disk: audit chain & revocations survive.
        let restarted = AppState::with_stage1_storage(
            metal_profile(),
            TEST_JWT_SECRET.to_vec(),
            mem_dir,
            audit_path.clone(),
            auth_dir,
            false,
        )
        .expect("reload stage1 storage");
        assert_eq!(restarted.audit.records().len(), expected_events);
        assert!(restarted.audit.verify_all().is_ok());
        let bob_claims = verify_jwt(&bob_tok, TEST_JWT_SECRET, std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs()).unwrap();
        assert!(restarted.revocations.is_revoked(&bob_claims.jti));

        // Flip 1 byte in audit.jsonl -> fail closed on reload.
        let raw = std::fs::read_to_string(&audit_path).unwrap();
        let tampered = raw.replacen("auth_login_ok", "auth_login_xx", 1);
        std::fs::write(&audit_path, tampered).unwrap();
        let err = AppState::with_stage1_storage(
            metal_profile(),
            TEST_JWT_SECRET.to_vec(),
            root.join("memory2"),
            audit_path,
            root.join("auth2"),
            false,
        )
        .expect_err("tampered audit must fail closed");
        assert!(matches!(err, LcError::AuditTampered(_)));

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn test_append_audit_surfaces_persistence_error_in_health() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let bad_dir =
            std::env::temp_dir().join(format!("lc_audit_err_dir_{}_{nanos}", std::process::id()));
        std::fs::create_dir_all(&bad_dir).expect("create dir to trigger write error");

        let mut app = AppState::new(metal_profile(), TEST_JWT_SECRET.to_vec());
        // Point audit_path at an existing directory so persisting JSONL fails deterministically.
        app.audit_path = Some(bad_dir.clone());
        let ctx = lc_core::TraceContext::new("tr-err", "task-err");
        app.append_audit(&ctx, 1_700_000_000_000, "test_event", "{}");
        assert!(
            app.audit_write_error().is_some(),
            "audit_write_error should be set on persistence failure"
        );

        let state = Arc::new(Mutex::new(app));
        let health_req = HttpRequest {
            method: "GET".into(),
            path: "/api/health".into(),
            query: String::new(),
            headers: vec![],
            body: String::new(),
        };
        let resp = route_request(&state, &health_req);
        assert_eq!(resp.status, 200);
        assert!(
            resp.body.contains("\"audit_write_error\":\"failed persisting audit record"),
            "health response should surface audit_write_error: {}",
            resp.body
        );

        let _ = std::fs::remove_dir_all(&bad_dir);
    }

    #[test]
    fn test_oversized_http_body_returns_413_over_tcp() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind ephemeral port");
        let addr = listener.local_addr().expect("local addr");
        let state = Arc::new(Mutex::new(AppState::new(
            metal_profile(),
            TEST_JWT_SECRET.to_vec(),
        )));
        let server_state = Arc::clone(&state);
        let handle = thread::spawn(move || {
            serve_listener(listener, server_state, Some(1)).expect("serve one request");
        });

        let mut stream = TcpStream::connect(addr).expect("connect to test server");
        let oversized = MAX_HTTP_BODY_BYTES + 1;
        let req = format!(
            "POST /api/ocr/jobs HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: {oversized}\r\nConnection: close\r\n\r\n"
        );
        stream.write_all(req.as_bytes()).expect("write header");
        stream.flush().expect("flush header");

        let mut raw = String::new();
        stream.read_to_string(&mut raw).expect("read response");
        assert!(
            raw.starts_with("HTTP/1.1 413 Payload Too Large"),
            "expected 413 Payload Too Large, got: {raw}"
        );
        assert!(raw.contains("\"error\":\""));

        handle.join().expect("server thread join");
    }

    #[test]
    fn test_health_stays_responsive_while_slow_worker_runs() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind ephemeral port");
        let addr = listener.local_addr().expect("local addr");
        let state = Arc::new(Mutex::new(AppState::new(
            metal_profile(),
            TEST_JWT_SECRET.to_vec(),
        )));
        let now_s = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs();
        let eng_tok = issue_jwt(
            &JwtClaims::new("eng", Role::Engineer, now_s + 3600),
            TEST_JWT_SECRET,
        )
        .expect("issue jwt");

        let server_state = Arc::clone(&state);
        let handle = thread::spawn(move || {
            serve_listener(listener, server_state, None).expect("serve loop");
        });

        // Start a slow sandbox python worker (~0.6s sleep) via /api/workers/run.
        let worker_tok = eng_tok.clone();
        let worker_thread = thread::spawn(move || {
            let body = r#"{"worker":"sandbox","action":"run_code","args":{"code":"import time\ntime.sleep(0.6)\nprint('slow_done')"}}"#;
            send_http(addr, "POST", "/api/workers/run", Some(&worker_tok), body)
        });

        // Give worker thread a moment to enter Python subprocess execution.
        thread::sleep(std::time::Duration::from_millis(120));

        let t0 = std::time::Instant::now();
        let (health_status, health_body) = send_http(addr, "GET", "/api/health", None, "");
        let elapsed_ms = t0.elapsed().as_millis();
        assert_eq!(health_status, 200);
        assert!(health_body.contains("\"status\":\"ok\""));
        assert!(
            elapsed_ms < 250,
            "expected /api/health to respond quickly while worker runs, took {elapsed_ms}ms"
        );

        let (worker_status, worker_body) = worker_thread.join().expect("worker thread join");
        assert!(
            worker_status == 200 || worker_status == 400,
            "unexpected worker status {worker_status}: {worker_body}"
        );
        // Drop handle cleanly (detached listener thread exits at process teardown).
        drop(handle);
    }
}
