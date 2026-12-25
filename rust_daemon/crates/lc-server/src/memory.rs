//! Pure-Rust `std` persistent conversation memory, pinned facts, and 3-tier context compaction.
//!
//! Zero external dependencies: includes a self-contained recursive-descent JSON parser,
//! atomic temp-file writes, path-traversal-safe ID validation, and integration with
//! `lc_agent::compactor`.

use std::collections::HashMap;
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};

use lc_agent::{compact_context, estimate_tokens, CompactionTier, ContextMessage};
use lc_core::{escape_json, LcError};

use crate::ChatMessage;

/// Maximum allowed length for a conversation or fact identifier.
pub const MAX_ID_LEN: usize = 80;

/// Maximum length of a derived conversation title (in Unicode scalar values).
pub const MAX_TITLE_CHARS: usize = 60;

/// Maximum length of a pinned memory fact (in Unicode scalar values).
pub const MAX_FACT_CHARS: usize = 500;

/// Maximum length of a deterministic rolling checkpoint summary (in Unicode scalar values).
pub const MAX_SUMMARY_CHARS: usize = 1800;

/// Maximum length of a single summary bullet excerpt.
const MAX_EXCERPT_CHARS: usize = 120;

/// Metadata tracked alongside each persisted conversation.
#[derive(Debug, Clone)]
pub struct ConversationMeta {
    pub id: String,
    pub title: String,
    pub summary: String,
    pub compaction_tier: String, // "none" | "tier1_prune" | "tier2_tail_offload" | "tier3_summarize"
    pub updated_at_ms: u64,
    pub created_at_ms: u64,
}

/// Complete persisted conversation record.
#[derive(Debug, Clone)]
pub struct StoredConversation {
    pub meta: ConversationMeta,
    pub messages: Vec<ChatMessage>,
}

/// Pinned global memory fact injected into chat and agent prompts.
#[derive(Debug, Clone)]
pub struct MemoryFact {
    pub id: String,
    pub content: String,
    pub category: String, // "fact" | "preference" | "equipment" | "rule"
    pub created_at_ms: u64,
}

/// Telemetry emitted after evaluating or applying 3-tier context compaction.
#[derive(Debug, Clone)]
pub struct CompactionReport {
    pub tier: String,
    pub tokens_before: usize,
    pub tokens_after: usize,
    pub budget_tokens: usize,
    pub utilization_pct: u32,
    pub compacted: bool,
    pub summary_required: bool,
    pub messages_before: usize,
    pub messages_after: usize,
}

/// Validates and returns a safe filesystem identifier matching `[a-zA-Z0-9._-]`.
///
/// Rejects empty strings, `.`, `..`, any `..` substring, `/`, `\`, and IDs over 80 chars.
pub fn sanitize_id(raw: &str) -> Result<String, LcError> {
    if raw.is_empty() {
        return Err(LcError::InvalidInput("identifier must not be empty".into()));
    }
    if raw.len() > MAX_ID_LEN {
        return Err(LcError::InvalidInput(format!(
            "identifier exceeds maximum length of {MAX_ID_LEN} chars"
        )));
    }
    if raw == "." || raw == ".." || raw.contains("..") {
        return Err(LcError::InvalidInput("identifier contains disallowed '..' segment".into()));
    }
    if raw.contains('/') || raw.contains('\\') {
        return Err(LcError::InvalidInput("identifier contains disallowed path separator".into()));
    }
    if !raw
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_' || b == b'-')
    {
        return Err(LcError::InvalidInput(
            "identifier may only contain [a-zA-Z0-9._-]".into(),
        ));
    }
    Ok(raw.to_string())
}

/// Normalizes and validates a pinned fact category.
pub fn normalize_category(raw: Option<&str>) -> Result<String, LcError> {
    let trimmed = raw.unwrap_or("fact").trim().to_ascii_lowercase();
    match trimmed.as_str() {
        "" => Ok("fact".into()),
        "fact" | "preference" | "equipment" | "rule" => Ok(trimmed),
        other => Err(LcError::InvalidInput(format!(
            "invalid category '{other}'; expected fact, preference, equipment, or rule"
        ))),
    }
}

/// Derives a concise single-line title from the first user message in `messages`.
pub fn derive_title(messages: &[ChatMessage]) -> String {
    let first_user = messages
        .iter()
        .find(|m| m.role.eq_ignore_ascii_case("user"))
        .map(|m| m.content.as_str())
        .unwrap_or("");
    let collapsed = collapse_whitespace(first_user);
    if collapsed.is_empty() {
        "New chat".to_string()
    } else {
        truncate_chars(&collapsed, MAX_TITLE_CHARS)
    }
}

/// Maps a [`CompactionTier`] to its canonical wire string.
pub fn tier_str(t: CompactionTier) -> &'static str {
    match t {
        CompactionTier::None => "none",
        CompactionTier::Tier1Prune => "tier1_prune",
        CompactionTier::Tier2TailOffload => "tier2_tail_offload",
        CompactionTier::Tier3Summarize => "tier3_summarize",
    }
}

/// Formats pinned memory facts as a compact `[PINNED_MEMORY]` system block.
///
/// Returns `None` when `facts` is empty.
pub fn format_pinned_facts_system(facts: &[MemoryFact]) -> Option<String> {
    if facts.is_empty() {
        return None;
    }
    let mut out = String::from("[PINNED_MEMORY]\n");
    for (idx, fact) in facts.iter().enumerate() {
        if idx > 0 {
            out.push('\n');
        }
        out.push_str(&format!("- [{}] {}", fact.category, fact.content));
    }
    Some(out)
}

/// Computes integer percentage utilization clamped cleanly against zero budgets.
pub fn compute_utilization_pct(tokens: usize, budget_tokens: usize) -> u32 {
    if budget_tokens == 0 {
        return if tokens == 0 { 0 } else { 100 };
    }
    let pct = (tokens as u128).saturating_mul(100) / (budget_tokens as u128);
    pct.min(u32::MAX as u128) as u32
}

/// Estimates total token count for a slice of chat messages.
pub fn estimate_messages_tokens(messages: &[ChatMessage]) -> usize {
    messages
        .iter()
        .fold(0usize, |acc, m| acc.saturating_add(estimate_tokens(&m.content)))
}

/// Runs 3-tier deterministic context compaction over `messages` using `lc_agent::compact_context`.
///
/// When Tier 2 or Tier 3 offloads older non-system turns, concise excerpt bullets are
/// deterministically appended to `existing_summary` (capped at [`MAX_SUMMARY_CHARS`],
/// keeping the newest bullets) without inventing ungrounded text.
pub fn compact_conversation_messages(
    messages: &[ChatMessage],
    existing_summary: &str,
    budget_tokens: usize,
    keep_tail: usize,
) -> (Vec<ChatMessage>, String, CompactionReport) {
    let context_msgs: Vec<ContextMessage> = messages
        .iter()
        .map(|m| ContextMessage {
            role: m.role.clone(),
            content: m.content.clone(),
            is_tool_output: m.role.eq_ignore_ascii_case("tool"),
            approx_tokens: estimate_tokens(&m.content),
            artifact_ref: None,
        })
        .collect();

    let result = compact_context(context_msgs, budget_tokens, keep_tail);
    let tier = result.tier;
    let tail_start = messages.len().saturating_sub(keep_tail);

    let mut updated_summary = existing_summary.trim().to_string();
    if matches!(
        tier,
        CompactionTier::Tier2TailOffload | CompactionTier::Tier3Summarize
    ) {
        let mut new_bullets = Vec::new();
        for (idx, msg) in messages.iter().enumerate() {
            if idx < tail_start && !msg.role.eq_ignore_ascii_case("system") {
                let excerpt = truncate_chars(&collapse_whitespace(&msg.content), MAX_EXCERPT_CHARS);
                if !excerpt.is_empty() {
                    new_bullets.push(format!("- [{}] {}", msg.role, excerpt));
                }
            }
        }
        updated_summary = append_summary_bullets(&updated_summary, &new_bullets, MAX_SUMMARY_CHARS);
    }

    let kept: Vec<ChatMessage> = result
        .messages
        .into_iter()
        .map(|cm| ChatMessage {
            role: cm.role,
            content: cm.content,
        })
        .collect();

    let messages_before = messages.len();
    let messages_after = kept.len();
    let compacted = tier != CompactionTier::None
        && (result.tokens_after < result.tokens_before || messages_after < messages_before);
    let utilization_pct = compute_utilization_pct(result.tokens_before, budget_tokens);

    let report = CompactionReport {
        tier: tier_str(tier).to_string(),
        tokens_before: result.tokens_before,
        tokens_after: result.tokens_after,
        budget_tokens,
        utilization_pct,
        compacted,
        summary_required: result.summary_required,
        messages_before,
        messages_after,
    };

    (kept, updated_summary, report)
}

fn collapse_whitespace(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut prev_ws = false;
    for ch in text.trim().chars() {
        if ch.is_whitespace() {
            if !prev_ws && !out.is_empty() {
                out.push(' ');
            }
            prev_ws = true;
        } else {
            out.push(ch);
            prev_ws = false;
        }
    }
    out
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    let mut chars = text.chars();
    let taken: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        if max_chars > 1 {
            let trimmed: String = taken.chars().take(max_chars - 1).collect();
            format!("{trimmed}…")
        } else {
            taken
        }
    } else {
        taken
    }
}

fn append_summary_bullets(existing: &str, new_bullets: &[String], max_chars: usize) -> String {
    let mut lines: Vec<String> = existing
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .map(ToOwned::to_owned)
        .collect();
    for bullet in new_bullets {
        if !lines.last().map(|l| l == bullet).unwrap_or(false) {
            lines.push(bullet.clone());
        }
    }
    if lines.is_empty() {
        return String::new();
    }

    // Keep the newest bullets within `max_chars`.
    let mut kept_rev: Vec<String> = Vec::new();
    let mut total_chars: usize = 0;
    for line in lines.into_iter().rev() {
        let sep = if kept_rev.is_empty() { 0 } else { 1 };
        let line_len = line.chars().count();
        if total_chars + sep + line_len <= max_chars {
            kept_rev.push(line);
            total_chars += sep + line_len;
        } else if kept_rev.is_empty() {
            kept_rev.push(truncate_chars(&line, max_chars));
            break;
        } else {
            break;
        }
    }
    kept_rev.reverse();
    kept_rev.join("\n")
}

/// Restart-safe atomic disk store for conversations and pinned memory facts.
#[derive(Debug, Clone)]
pub struct MemoryStore {
    dir: Option<PathBuf>,
}

impl MemoryStore {
    /// Creates a non-persistent in-memory store (used by unit tests and fallback mode).
    pub fn in_memory() -> Self {
        Self { dir: None }
    }

    /// Opens (creating if missing) a persistent memory directory with `conversations/` subdir.
    pub fn open(dir: PathBuf) -> Result<Self, LcError> {
        let conv_dir = dir.join("conversations");
        fs::create_dir_all(&conv_dir).map_err(|e| {
            LcError::Io(format!(
                "failed creating memory directory '{}': {e}",
                conv_dir.display()
            ))
        })?;
        Ok(Self { dir: Some(dir) })
    }

    fn conv_dir(&self) -> Option<PathBuf> {
        self.dir.as_ref().map(|d| d.join("conversations"))
    }

    fn conv_path(&self, id: &str) -> Result<Option<PathBuf>, LcError> {
        let safe_id = sanitize_id(id)?;
        Ok(self.conv_dir().map(|d| d.join(format!("{safe_id}.json"))))
    }

    fn facts_path(&self) -> Option<PathBuf> {
        self.dir.as_ref().map(|d| d.join("facts.json"))
    }

    /// Atomically writes `conv` as JSON to `<dir>/conversations/<id>.json`.
    pub fn save_conversation(&self, conv: &StoredConversation) -> Result<(), LcError> {
        let path = match self.conv_path(&conv.meta.id)? {
            Some(p) => p,
            None => return Ok(()),
        };
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| {
                LcError::Io(format!(
                    "failed ensuring conversations dir '{}': {e}",
                    parent.display()
                ))
            })?;
        }
        let json = serialize_conversation(conv);
        write_atomic(&path, &json)
    }

    /// Removes a persisted conversation file if it exists.
    pub fn delete_conversation(&self, id: &str) -> Result<(), LcError> {
        let path = match self.conv_path(id)? {
            Some(p) => p,
            None => return Ok(()),
        };
        if path.exists() {
            fs::remove_file(&path).map_err(|e| {
                LcError::Io(format!(
                    "failed deleting conversation '{}': {e}",
                    path.display()
                ))
            })?;
        }
        Ok(())
    }

    /// Atomically writes all pinned memory facts to `<dir>/facts.json`.
    pub fn save_facts(&self, facts: &[MemoryFact]) -> Result<(), LcError> {
        let path = match self.facts_path() {
            Some(p) => p,
            None => return Ok(()),
        };
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| {
                LcError::Io(format!(
                    "failed ensuring memory dir '{}': {e}",
                    parent.display()
                ))
            })?;
        }
        let json = serialize_facts(facts);
        write_atomic(&path, &json)
    }

    /// Loads all valid conversations and pinned facts from disk, skipping corrupt files gracefully.
    pub fn load_all(&self) -> (HashMap<String, StoredConversation>, Vec<MemoryFact>) {
        let mut conversations = HashMap::new();
        let mut facts = Vec::new();

        if let Some(conv_dir) = self.conv_dir() {
            if let Ok(entries) = fs::read_dir(&conv_dir) {
                for entry in entries.flatten() {
                    let path = entry.path();
                    if path.extension().and_then(|e| e.to_str()) != Some("json") {
                        continue;
                    }
                    let raw = match fs::read_to_string(&path) {
                        Ok(s) => s,
                        Err(e) => {
                            eprintln!(
                                "WARN: skipping unreadable conversation file '{}': {e}",
                                path.display()
                            );
                            continue;
                        }
                    };
                    match parse_conversation(&raw) {
                        Ok(conv) => {
                            conversations.insert(conv.meta.id.clone(), conv);
                        }
                        Err(e) => {
                            eprintln!(
                                "WARN: skipping invalid conversation file '{}': {e}",
                                path.display()
                            );
                        }
                    }
                }
            }
        }

        if let Some(facts_path) = self.facts_path() {
            if facts_path.exists() {
                match fs::read_to_string(&facts_path) {
                    Ok(raw) => match parse_facts(&raw) {
                        Ok(loaded) => facts = loaded,
                        Err(e) => {
                            eprintln!(
                                "WARN: skipping invalid facts file '{}': {e}",
                                facts_path.display()
                            );
                        }
                    },
                    Err(e) => {
                        eprintln!(
                            "WARN: skipping unreadable facts file '{}': {e}",
                            facts_path.display()
                        );
                    }
                }
            }
        }

        (conversations, facts)
    }

    /// Returns total bytes occupied by persisted memory files on disk.
    pub fn disk_bytes(&self) -> u64 {
        let mut total: u64 = 0;
        if let Some(facts_path) = self.facts_path() {
            if let Ok(meta) = fs::metadata(&facts_path) {
                total = total.saturating_add(meta.len());
            }
        }
        if let Some(conv_dir) = self.conv_dir() {
            if let Ok(entries) = fs::read_dir(&conv_dir) {
                for entry in entries.flatten() {
                    let path = entry.path();
                    if path.is_file() {
                        if let Ok(meta) = fs::metadata(&path) {
                            total = total.saturating_add(meta.len());
                        }
                    }
                }
            }
        }
        total
    }
}

fn write_atomic(target: &Path, content: &str) -> Result<(), LcError> {
    let mut tmp_os = target.as_os_str().to_os_string();
    tmp_os.push(".tmp");
    let tmp_path = PathBuf::from(tmp_os);

    {
        let mut file = File::create(&tmp_path).map_err(|e| {
            LcError::Io(format!(
                "failed creating temp file '{}': {e}",
                tmp_path.display()
            ))
        })?;
        file.write_all(content.as_bytes()).map_err(|e| {
            let _ = fs::remove_file(&tmp_path);
            LcError::Io(format!(
                "failed writing temp file '{}': {e}",
                tmp_path.display()
            ))
        })?;
        file.sync_all().map_err(|e| {
            let _ = fs::remove_file(&tmp_path);
            LcError::Io(format!(
                "failed syncing temp file '{}': {e}",
                tmp_path.display()
            ))
        })?;
    }

    if let Err(first_err) = fs::rename(&tmp_path, target) {
        // Windows fallback when destination already exists or is locked briefly.
        if target.exists() {
            let _ = fs::remove_file(target);
        }
        if let Err(second_err) = fs::rename(&tmp_path, target) {
            let _ = fs::remove_file(&tmp_path);
            return Err(LcError::Io(format!(
                "failed renaming '{}' to '{}': {first_err}; retry failed: {second_err}",
                tmp_path.display(),
                target.display()
            )));
        }
    }
    Ok(())
}

/// Serializes a [`StoredConversation`] to JSON using pure Rust `std`.
pub fn serialize_conversation(conv: &StoredConversation) -> String {
    let msgs_json: Vec<String> = conv
        .messages
        .iter()
        .map(|m| {
            format!(
                "{{\"role\":\"{}\",\"content\":\"{}\"}}",
                escape_json(&m.role),
                escape_json(&m.content)
            )
        })
        .collect();
    format!(
        "{{\"id\":\"{}\",\"title\":\"{}\",\"summary\":\"{}\",\"compaction_tier\":\"{}\",\"created_at_ms\":{},\"updated_at_ms\":{},\"messages\":[{}]}}",
        escape_json(&conv.meta.id),
        escape_json(&conv.meta.title),
        escape_json(&conv.meta.summary),
        escape_json(&conv.meta.compaction_tier),
        conv.meta.created_at_ms,
        conv.meta.updated_at_ms,
        msgs_json.join(",")
    )
}

/// Parses a [`StoredConversation`] from JSON using pure Rust `std`.
pub fn parse_conversation(raw: &str) -> Result<StoredConversation, LcError> {
    let val = parse_json(raw)?;
    let obj = val
        .as_object()
        .ok_or_else(|| LcError::InvalidInput("conversation JSON must be an object".into()))?;

    let raw_id = obj
        .get("id")
        .and_then(JsonValue::as_str)
        .ok_or_else(|| LcError::InvalidInput("missing conversation 'id'".into()))?;
    let id = sanitize_id(raw_id)?;

    let title = obj
        .get("title")
        .and_then(JsonValue::as_str)
        .unwrap_or("New chat")
        .to_string();
    let summary = obj
        .get("summary")
        .and_then(JsonValue::as_str)
        .unwrap_or("")
        .to_string();
    let compaction_tier = obj
        .get("compaction_tier")
        .and_then(JsonValue::as_str)
        .unwrap_or("none")
        .to_string();
    let created_at_ms = obj
        .get("created_at_ms")
        .and_then(JsonValue::as_u64)
        .unwrap_or(0);
    let updated_at_ms = obj
        .get("updated_at_ms")
        .and_then(JsonValue::as_u64)
        .unwrap_or(created_at_ms);

    let mut messages = Vec::new();
    if let Some(arr) = obj.get("messages").and_then(JsonValue::as_array) {
        for item in arr {
            let m_obj = item
                .as_object()
                .ok_or_else(|| LcError::InvalidInput("message entry must be an object".into()))?;
            let role = m_obj
                .get("role")
                .and_then(JsonValue::as_str)
                .ok_or_else(|| LcError::InvalidInput("message missing 'role'".into()))?
                .to_string();
            let content = m_obj
                .get("content")
                .and_then(JsonValue::as_str)
                .ok_or_else(|| LcError::InvalidInput("message missing 'content'".into()))?
                .to_string();
            messages.push(ChatMessage { role, content });
        }
    }

    Ok(StoredConversation {
        meta: ConversationMeta {
            id,
            title,
            summary,
            compaction_tier,
            updated_at_ms,
            created_at_ms,
        },
        messages,
    })
}

/// Serializes pinned memory facts to JSON using pure Rust `std`.
pub fn serialize_facts(facts: &[MemoryFact]) -> String {
    let items: Vec<String> = facts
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
    format!("{{\"facts\":[{}]}}", items.join(","))
}

/// Parses pinned memory facts from JSON using pure Rust `std`.
pub fn parse_facts(raw: &str) -> Result<Vec<MemoryFact>, LcError> {
    let val = parse_json(raw)?;
    let arr = match &val {
        JsonValue::Object(map) => map
            .get("facts")
            .and_then(JsonValue::as_array)
            .ok_or_else(|| LcError::InvalidInput("facts JSON missing 'facts' array".into()))?,
        JsonValue::Array(items) => items,
        _ => {
            return Err(LcError::InvalidInput(
                "facts JSON must be an object or array".into(),
            ))
        }
    };

    let mut facts = Vec::with_capacity(arr.len());
    for item in arr {
        let obj = item
            .as_object()
            .ok_or_else(|| LcError::InvalidInput("fact entry must be an object".into()))?;
        let raw_id = obj
            .get("id")
            .and_then(JsonValue::as_str)
            .ok_or_else(|| LcError::InvalidInput("fact missing 'id'".into()))?;
        let id = sanitize_id(raw_id)?;
        let content = obj
            .get("content")
            .and_then(JsonValue::as_str)
            .ok_or_else(|| LcError::InvalidInput("fact missing 'content'".into()))?
            .to_string();
        let category = normalize_category(obj.get("category").and_then(JsonValue::as_str))?;
        let created_at_ms = obj
            .get("created_at_ms")
            .and_then(JsonValue::as_u64)
            .unwrap_or(0);
        facts.push(MemoryFact {
            id,
            content,
            category,
            created_at_ms,
        });
    }
    Ok(facts)
}

// ---------------------------------------------------------------------------
// Minimal recursive-descent JSON parser (zero external crates)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
enum JsonValue {
    Null,
    Bool(bool),
    Number(String),
    String(String),
    Array(Vec<JsonValue>),
    Object(HashMap<String, JsonValue>),
}

impl JsonValue {
    fn as_str(&self) -> Option<&str> {
        match self {
            Self::String(s) => Some(s.as_str()),
            _ => None,
        }
    }

    fn as_u64(&self) -> Option<u64> {
        match self {
            Self::Number(n) => n.parse::<u64>().ok(),
            _ => None,
        }
    }

    fn as_array(&self) -> Option<&[JsonValue]> {
        match self {
            Self::Array(a) => Some(a.as_slice()),
            _ => None,
        }
    }

    fn as_object(&self) -> Option<&HashMap<String, JsonValue>> {
        match self {
            Self::Object(o) => Some(o),
            _ => None,
        }
    }
}

struct JsonParser<'a> {
    input: &'a str,
    pos: usize,
}

impl<'a> JsonParser<'a> {
    fn new(input: &'a str) -> Self {
        Self { input, pos: 0 }
    }

    fn remaining(&self) -> &'a str {
        &self.input[self.pos..]
    }

    fn peek_byte(&self) -> Option<u8> {
        self.input.as_bytes().get(self.pos).copied()
    }

    fn next_char(&mut self) -> Option<char> {
        let ch = self.remaining().chars().next()?;
        self.pos += ch.len_utf8();
        Some(ch)
    }

    fn skip_ws(&mut self) {
        while let Some(b) = self.peek_byte() {
            if matches!(b, b' ' | b'\t' | b'\r' | b'\n') {
                self.pos += 1;
            } else {
                break;
            }
        }
    }

    fn parse_value(&mut self) -> Result<JsonValue, LcError> {
        self.skip_ws();
        match self.peek_byte() {
            Some(b'{') => self.parse_object(),
            Some(b'[') => self.parse_array(),
            Some(b'"') => self.parse_string().map(JsonValue::String),
            Some(b't') => self.parse_literal("true", JsonValue::Bool(true)),
            Some(b'f') => self.parse_literal("false", JsonValue::Bool(false)),
            Some(b'n') => self.parse_literal("null", JsonValue::Null),
            Some(b'-' | b'0'..=b'9') => self.parse_number(),
            Some(b) => Err(LcError::InvalidInput(format!(
                "unexpected JSON character '{}' at byte {}",
                b as char, self.pos
            ))),
            None => Err(LcError::InvalidInput("unexpected end of JSON input".into())),
        }
    }

    fn parse_literal(&mut self, literal: &str, value: JsonValue) -> Result<JsonValue, LcError> {
        if self.remaining().starts_with(literal) {
            self.pos += literal.len();
            Ok(value)
        } else {
            Err(LcError::InvalidInput(format!(
                "expected '{literal}' at byte {}",
                self.pos
            )))
        }
    }

    fn parse_number(&mut self) -> Result<JsonValue, LcError> {
        let start = self.pos;
        if self.peek_byte() == Some(b'-') {
            self.pos += 1;
        }
        let int_start = self.pos;
        while matches!(self.peek_byte(), Some(b'0'..=b'9')) {
            self.pos += 1;
        }
        if self.pos == int_start {
            return Err(LcError::InvalidInput(format!(
                "invalid JSON number at byte {start}"
            )));
        }
        if self.peek_byte() == Some(b'.') {
            self.pos += 1;
            let frac_start = self.pos;
            while matches!(self.peek_byte(), Some(b'0'..=b'9')) {
                self.pos += 1;
            }
            if self.pos == frac_start {
                return Err(LcError::InvalidInput(format!(
                    "invalid fractional JSON number at byte {start}"
                )));
            }
        }
        if matches!(self.peek_byte(), Some(b'e' | b'E')) {
            self.pos += 1;
            if matches!(self.peek_byte(), Some(b'+' | b'-')) {
                self.pos += 1;
            }
            let exp_start = self.pos;
            while matches!(self.peek_byte(), Some(b'0'..=b'9')) {
                self.pos += 1;
            }
            if self.pos == exp_start {
                return Err(LcError::InvalidInput(format!(
                    "invalid exponent in JSON number at byte {start}"
                )));
            }
        }
        Ok(JsonValue::Number(self.input[start..self.pos].to_string()))
    }

    fn parse_hex4(&mut self) -> Result<u16, LcError> {
        if self.remaining().len() < 4 {
            return Err(LcError::InvalidInput("truncated \\uXXXX escape".into()));
        }
        let slice = &self.input[self.pos..self.pos + 4];
        let val = u16::from_str_radix(slice, 16)
            .map_err(|_| LcError::InvalidInput(format!("invalid hex escape '\\u{slice}'")))?;
        self.pos += 4;
        Ok(val)
    }

    fn parse_string(&mut self) -> Result<String, LcError> {
        if self.peek_byte() != Some(b'"') {
            return Err(LcError::InvalidInput("expected '\"'".into()));
        }
        self.pos += 1;
        let mut out = String::new();
        while let Some(ch) = self.next_char() {
            match ch {
                '"' => return Ok(out),
                '\\' => {
                    let esc = self
                        .next_char()
                        .ok_or_else(|| LcError::InvalidInput("truncated JSON escape".into()))?;
                    match esc {
                        '"' => out.push('"'),
                        '\\' => out.push('\\'),
                        '/' => out.push('/'),
                        'b' => out.push('\x08'),
                        'f' => out.push('\x0c'),
                        'n' => out.push('\n'),
                        'r' => out.push('\r'),
                        't' => out.push('\t'),
                        'u' => {
                            let code = self.parse_hex4()?;
                            if (0xD800..=0xDBFF).contains(&code) {
                                // UTF-16 surrogate pair
                                if self.remaining().starts_with("\\u") {
                                    self.pos += 2;
                                    let low = self.parse_hex4()?;
                                    if (0xDC00..=0xDFFF).contains(&low) {
                                        let scalar = 0x10000
                                            + (((code as u32) - 0xD800) << 10)
                                            + ((low as u32) - 0xDC00);
                                        if let Some(decoded) = char::from_u32(scalar) {
                                            out.push(decoded);
                                        }
                                    } else {
                                        out.push('\u{FFFD}');
                                    }
                                } else {
                                    out.push('\u{FFFD}');
                                }
                            } else if let Some(decoded) = char::from_u32(code as u32) {
                                out.push(decoded);
                            } else {
                                out.push('\u{FFFD}');
                            }
                        }
                        other => {
                            return Err(LcError::InvalidInput(format!(
                                "invalid JSON escape '\\{other}'"
                            )));
                        }
                    }
                }
                c if (c as u32) < 0x20 => {
                    return Err(LcError::InvalidInput(
                        "unescaped control character in JSON string".into(),
                    ));
                }
                c => out.push(c),
            }
        }
        Err(LcError::InvalidInput("unterminated JSON string".into()))
    }

    fn parse_array(&mut self) -> Result<JsonValue, LcError> {
        self.pos += 1; // skip '['
        let mut items = Vec::new();
        self.skip_ws();
        if self.peek_byte() == Some(b']') {
            self.pos += 1;
            return Ok(JsonValue::Array(items));
        }
        loop {
            items.push(self.parse_value()?);
            self.skip_ws();
            match self.peek_byte() {
                Some(b',') => self.pos += 1,
                Some(b']') => {
                    self.pos += 1;
                    return Ok(JsonValue::Array(items));
                }
                _ => {
                    return Err(LcError::InvalidInput(format!(
                        "expected ',' or ']' in JSON array at byte {}",
                        self.pos
                    )));
                }
            }
        }
    }

    fn parse_object(&mut self) -> Result<JsonValue, LcError> {
        self.pos += 1; // skip '{'
        let mut map = HashMap::new();
        self.skip_ws();
        if self.peek_byte() == Some(b'}') {
            self.pos += 1;
            return Ok(JsonValue::Object(map));
        }
        loop {
            self.skip_ws();
            let key = self.parse_string()?;
            self.skip_ws();
            if self.peek_byte() != Some(b':') {
                return Err(LcError::InvalidInput(format!(
                    "expected ':' after object key at byte {}",
                    self.pos
                )));
            }
            self.pos += 1;
            let value = self.parse_value()?;
            map.insert(key, value);
            self.skip_ws();
            match self.peek_byte() {
                Some(b',') => self.pos += 1,
                Some(b'}') => {
                    self.pos += 1;
                    return Ok(JsonValue::Object(map));
                }
                _ => {
                    return Err(LcError::InvalidInput(format!(
                        "expected ',' or '}}' in JSON object at byte {}",
                        self.pos
                    )));
                }
            }
        }
    }
}

fn parse_json(raw: &str) -> Result<JsonValue, LcError> {
    let mut parser = JsonParser::new(raw);
    let value = parser.parse_value()?;
    parser.skip_ws();
    if parser.pos != raw.len() {
        return Err(LcError::InvalidInput(format!(
            "trailing characters in JSON at byte {}",
            parser.pos
        )));
    }
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn unique_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!("lc_mem_test_{label}_{}_{nanos}", std::process::id()))
    }

    #[test]
    fn test_sanitize_id_rules() {
        assert_eq!(sanitize_id("conv-123_abc.v1").unwrap(), "conv-123_abc.v1");
        assert_eq!(sanitize_id("fact-42").unwrap(), "fact-42");

        assert!(sanitize_id("").is_err());
        assert!(sanitize_id(".").is_err());
        assert!(sanitize_id("..").is_err());
        assert!(sanitize_id("../etc/passwd").is_err());
        assert!(sanitize_id("foo..bar").is_err());
        assert!(sanitize_id("a/b").is_err());
        assert!(sanitize_id("a\\b").is_err());
        assert!(sanitize_id("bad id").is_err());
        assert!(sanitize_id("bad$id").is_err());

        let too_long = "a".repeat(MAX_ID_LEN + 1);
        assert!(sanitize_id(&too_long).is_err());
        let exact_max = "a".repeat(MAX_ID_LEN);
        assert!(sanitize_id(&exact_max).is_ok());
    }

    #[test]
    fn test_json_escape_unescape_roundtrip() {
        let tricky = "Line1\nLine2\r\nTab\t\"quoted\" \\ slash / ctrl:\x08\x0c unicode: café 日本語 🚀";
        let conv = StoredConversation {
            meta: ConversationMeta {
                id: "conv-unicode".into(),
                title: "Title \"with\" \\ escapes".into(),
                summary: "- [user] line1\n- [assistant] line2".into(),
                compaction_tier: "tier2_tail_offload".into(),
                created_at_ms: 1_700_000_000_123,
                updated_at_ms: 1_700_000_009_999,
            },
            messages: vec![
                ChatMessage {
                    role: "user".into(),
                    content: tricky.into(),
                },
                ChatMessage {
                    role: "assistant".into(),
                    content: "ok ✓".into(),
                },
            ],
        };
        let encoded = serialize_conversation(&conv);
        let decoded = parse_conversation(&encoded).expect("round-trip parse should succeed");
        assert_eq!(decoded.meta.id, conv.meta.id);
        assert_eq!(decoded.meta.title, conv.meta.title);
        assert_eq!(decoded.meta.summary, conv.meta.summary);
        assert_eq!(decoded.meta.compaction_tier, conv.meta.compaction_tier);
        assert_eq!(decoded.meta.created_at_ms, 1_700_000_000_123);
        assert_eq!(decoded.meta.updated_at_ms, 1_700_000_009_999);
        assert_eq!(decoded.messages.len(), 2);
        assert_eq!(decoded.messages[0].content, tricky);
        assert_eq!(decoded.messages[1].content, "ok ✓");

        // Also test \/ and UTF-16 surrogate pair parsing explicitly.
        let manual = r#"{"id":"c1","title":"a\/b","summary":"","compaction_tier":"none","created_at_ms":1,"updated_at_ms":2,"messages":[{"role":"user","content":"smile \uD83D\uDE80 \u00e9"}]}"#;
        let parsed_manual = parse_conversation(manual).expect("manual escapes should parse");
        assert_eq!(parsed_manual.meta.title, "a/b");
        assert_eq!(parsed_manual.messages[0].content, "smile 🚀 é");
    }

    #[test]
    fn test_memory_store_persistence_across_reopen() {
        let dir = unique_temp_dir("persist");
        let store = MemoryStore::open(dir.clone()).expect("open store");

        let conv = StoredConversation {
            meta: ConversationMeta {
                id: "conv-1".into(),
                title: "Pump Inspection".into(),
                summary: "- [user] Check P-101 seal".into(),
                compaction_tier: "tier1_prune".into(),
                created_at_ms: 1000,
                updated_at_ms: 2000,
            },
            messages: vec![
                ChatMessage {
                    role: "user".into(),
                    content: "Check P-101 seal".into(),
                },
                ChatMessage {
                    role: "assistant".into(),
                    content: "Seal pressure is nominal.".into(),
                },
            ],
        };
        store.save_conversation(&conv).expect("save conv");

        let facts = vec![
            MemoryFact {
                id: "fact-1".into(),
                content: "Unit 3 cooling pump is P-101A".into(),
                category: "equipment".into(),
                created_at_ms: 1100,
            },
            MemoryFact {
                id: "fact-2".into(),
                content: "Always cite SOP clause numbers".into(),
                category: "rule".into(),
                created_at_ms: 1200,
            },
        ];
        store.save_facts(&facts).expect("save facts");
        assert!(store.disk_bytes() > 0);

        // Corrupt file should be skipped gracefully without breaking load_all.
        fs::write(dir.join("conversations/corrupt.json"), "{not valid json").unwrap();

        let reopened = MemoryStore::open(dir.clone()).expect("reopen store");
        let (loaded_convs, loaded_facts) = reopened.load_all();
        assert_eq!(loaded_convs.len(), 1);
        let c = loaded_convs.get("conv-1").expect("conv-1 reloaded");
        assert_eq!(c.meta.title, "Pump Inspection");
        assert_eq!(c.messages.len(), 2);
        assert_eq!(loaded_facts.len(), 2);
        assert_eq!(loaded_facts[0].category, "equipment");
        assert_eq!(loaded_facts[1].id, "fact-2");

        reopened.delete_conversation("conv-1").expect("delete conv-1");
        let (after_del, _) = reopened.load_all();
        assert!(after_del.is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_compact_conversation_messages_all_tiers_and_summary() {
        let budget = 10_000usize; // 1 token == 4 chars

        // Tier None (< 55%): 3000 / 10000 = 30%
        let m_none = vec![
            ChatMessage {
                role: "user".into(),
                content: "a".repeat(6000),
            },
            ChatMessage {
                role: "assistant".into(),
                content: "b".repeat(6000),
            },
        ];
        let (kept_none, sum_none, rep_none) =
            compact_conversation_messages(&m_none, "prev", budget, 6);
        assert_eq!(rep_none.tier, "none");
        assert!(!rep_none.compacted);
        assert!(!rep_none.summary_required);
        assert_eq!(kept_none.len(), 2);
        assert_eq!(sum_none, "prev");

        // Tier 1 Prune (55%-70%): 5600 / 10000 = 56% with old tool output > 800 tokens
        let m_t1 = vec![
            ChatMessage {
                role: "tool".into(),
                content: "t".repeat(1500 * 4),
            },
            ChatMessage {
                role: "user".into(),
                content: "u".repeat(2000 * 4),
            },
            ChatMessage {
                role: "assistant".into(),
                content: "a".repeat(2100 * 4),
            },
        ];
        let (kept_t1, _sum_t1, rep_t1) = compact_conversation_messages(&m_t1, "", budget, 2);
        assert_eq!(rep_t1.tier, "tier1_prune");
        assert!(rep_t1.compacted);
        assert!(!rep_t1.summary_required);
        assert!(rep_t1.tokens_after < rep_t1.tokens_before);
        assert_eq!(kept_t1.len(), 3);
        assert!(kept_t1[0].content.starts_with("[Pruned"));

        // Tier 2 Tail Offload (70%-82%): 7500 / 10000 = 75%
        let m_t2 = vec![
            ChatMessage {
                role: "system".into(),
                content: "s".repeat(500 * 4),
            },
            ChatMessage {
                role: "user".into(),
                content: format!("First valve check {}", "v".repeat(2900 * 4)),
            },
            ChatMessage {
                role: "assistant".into(),
                content: format!("Valve V-202 ok {}", "w".repeat(2900 * 4)),
            },
            ChatMessage {
                role: "user".into(),
                content: "u".repeat(600 * 4),
            },
            ChatMessage {
                role: "assistant".into(),
                content: "a".repeat(600 * 4),
            },
        ];
        let (kept_t2, sum_t2, rep_t2) =
            compact_conversation_messages(&m_t2, "- [user] earlier note", budget, 2);
        assert_eq!(rep_t2.tier, "tier2_tail_offload");
        assert!(rep_t2.compacted);
        assert!(!rep_t2.summary_required);
        assert_eq!(kept_t2.len(), 3); // system + last 2
        assert!(sum_t2.contains("earlier note"));
        assert!(sum_t2.contains("First valve check"));
        assert!(sum_t2.contains("Valve V-202 ok"));

        // Tier 3 Summarize (>= 82%): 8600 / 10000 = 86%
        let m_t3 = vec![
            ChatMessage {
                role: "user".into(),
                content: format!("Old prompt {}", "x".repeat(4000 * 4)),
            },
            ChatMessage {
                role: "assistant".into(),
                content: format!("Old answer {}", "y".repeat(4000 * 4)),
            },
            ChatMessage {
                role: "user".into(),
                content: "u".repeat(300 * 4),
            },
            ChatMessage {
                role: "assistant".into(),
                content: "a".repeat(300 * 4),
            },
        ];
        let (kept_t3, sum_t3, rep_t3) = compact_conversation_messages(&m_t3, "", budget, 2);
        assert_eq!(rep_t3.tier, "tier3_summarize");
        assert!(rep_t3.compacted);
        assert!(rep_t3.summary_required);
        assert_eq!(kept_t3.len(), 2);
        assert!(sum_t3.contains("Old prompt"));
        assert!(sum_t3.contains("Old answer"));
        assert!(sum_t3.chars().count() <= MAX_SUMMARY_CHARS);
    }

    #[test]
    fn test_format_pinned_facts_system() {
        assert_eq!(format_pinned_facts_system(&[]), None);
        let facts = vec![
            MemoryFact {
                id: "fact-1".into(),
                content: "Use metric units".into(),
                category: "preference".into(),
                created_at_ms: 1,
            },
            MemoryFact {
                id: "fact-2".into(),
                content: "Boiler B-4 max pressure 120 bar".into(),
                category: "equipment".into(),
                created_at_ms: 2,
            },
        ];
        let formatted = format_pinned_facts_system(&facts).expect("should format block");
        assert!(formatted.starts_with("[PINNED_MEMORY]\n"));
        assert!(formatted.contains("- [preference] Use metric units"));
        assert!(formatted.contains("- [equipment] Boiler B-4 max pressure 120 bar"));
    }
}
