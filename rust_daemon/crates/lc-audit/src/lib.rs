//! Tamper-evident SHA-256 hash-chained audit log for LocalCodex (`lc-audit`).
//!
//! Uses only the Rust standard library plus `lc-core` and `lc-sovereignty` to stay
//! 100% offline-buildable with zero external crates.

use std::fmt::Write as _;
use std::fs::{self, OpenOptions};
use std::io::Write as _;
use std::path::Path;

use lc_core::{escape_json, LcError, TraceContext};
use lc_sovereignty::sha256_hex;

/// Previous-hash sentinel used by sequence 0 (the genesis record) in every chain.
pub const GENESIS_PREV_HASH: &str =
    "0000000000000000000000000000000000000000000000000000000000000000";

/// A single immutable entry inside an [`AuditChain`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuditRecord {
    pub seq: u64,
    pub timestamp_ms: u64,
    pub trace_id: String,
    pub task_id: String,
    pub event_type: String,
    pub payload: String,
    pub prev_hash: String,
    pub event_hash: String,
}

impl AuditRecord {
    /// Serializes this record as a single compact JSON line (without trailing newline).
    pub fn to_json_line(&self) -> String {
        format!(
            "{{\"seq\":{},\"timestamp_ms\":{},\"trace_id\":\"{}\",\"task_id\":\"{}\",\"event_type\":\"{}\",\"payload\":\"{}\",\"prev_hash\":\"{}\",\"event_hash\":\"{}\"}}",
            self.seq,
            self.timestamp_ms,
            escape_json(&self.trace_id),
            escape_json(&self.task_id),
            escape_json(&self.event_type),
            escape_json(&self.payload),
            escape_json(&self.prev_hash),
            escape_json(&self.event_hash),
        )
    }
}

/// Computes the deterministic SHA-256 event hash over canonical length-prefixed fields.
///
/// Length-prefixing every string field prevents concatenation boundary ambiguity.
pub fn compute_event_hash(
    seq: u64,
    timestamp_ms: u64,
    trace_id: &str,
    task_id: &str,
    event_type: &str,
    payload: &str,
    prev_hash: &str,
) -> String {
    let mut canonical = String::new();
    let _ = writeln!(canonical, "seq:{seq}");
    let _ = writeln!(canonical, "timestamp_ms:{timestamp_ms}");
    let _ = writeln!(canonical, "trace_id:{}:{trace_id}", trace_id.len());
    let _ = writeln!(canonical, "task_id:{}:{task_id}", task_id.len());
    let _ = writeln!(canonical, "event_type:{}:{event_type}", event_type.len());
    let _ = writeln!(canonical, "payload:{}:{payload}", payload.len());
    let _ = writeln!(canonical, "prev_hash:{}:{prev_hash}", prev_hash.len());
    sha256_hex(canonical.as_bytes())
}

/// Append-only in-memory audit chain backed by SHA-256 hash linkage.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct AuditChain {
    records: Vec<AuditRecord>,
}

impl AuditChain {
    /// Creates an empty [`AuditChain`].
    pub fn new() -> Self {
        Self {
            records: Vec::new(),
        }
    }

    /// Returns all records currently in the chain.
    pub fn records(&self) -> &[AuditRecord] {
        &self.records
    }

    /// Returns the hash of the latest record, or [`GENESIS_PREV_HASH`] if empty.
    pub fn head_hash(&self) -> &str {
        self.records
            .last()
            .map(|r| r.event_hash.as_str())
            .unwrap_or(GENESIS_PREV_HASH)
    }

    /// Appends a new hash-linked record to the chain and returns a reference to it.
    pub fn append(
        &mut self,
        ctx: &TraceContext,
        timestamp_ms: u64,
        event_type: impl Into<String>,
        payload: impl Into<String>,
    ) -> &AuditRecord {
        let seq = self.records.len() as u64;
        let event_type = event_type.into();
        let payload = payload.into();
        let prev_hash = self.head_hash().to_string();
        let event_hash = compute_event_hash(
            seq,
            timestamp_ms,
            &ctx.trace_id,
            &ctx.task_id,
            &event_type,
            &payload,
            &prev_hash,
        );

        self.records.push(AuditRecord {
            seq,
            timestamp_ms,
            trace_id: ctx.trace_id.clone(),
            task_id: ctx.task_id.clone(),
            event_type,
            payload,
            prev_hash,
            event_hash,
        });

        // Safe because we just pushed an element above.
        &self.records[self.records.len() - 1]
    }

    /// Verifies sequence continuity, `prev_hash` linkage, and every record's `event_hash`.
    pub fn verify_all(&self) -> Result<(), LcError> {
        let mut expected_prev = GENESIS_PREV_HASH;

        for (idx, rec) in self.records.iter().enumerate() {
            let expected_seq = idx as u64;
            if rec.seq != expected_seq {
                return Err(LcError::AuditTampered(format!(
                    "sequence mismatch at index {idx}: expected {expected_seq}, got {}",
                    rec.seq
                )));
            }
            if rec.prev_hash != expected_prev {
                return Err(LcError::AuditTampered(format!(
                    "prev_hash mismatch at seq {}: expected {expected_prev}, got {}",
                    rec.seq, rec.prev_hash
                )));
            }
            let recomputed = compute_event_hash(
                rec.seq,
                rec.timestamp_ms,
                &rec.trace_id,
                &rec.task_id,
                &rec.event_type,
                &rec.payload,
                &rec.prev_hash,
            );
            if rec.event_hash != recomputed {
                return Err(LcError::AuditTampered(format!(
                    "event_hash mismatch at seq {}: expected {recomputed}, got {}",
                    rec.seq, rec.event_hash
                )));
            }
            expected_prev = &rec.event_hash;
        }

        Ok(())
    }

    /// Serializes the entire chain as newline-delimited JSON objects (JSONL).
    pub fn to_jsonl(&self) -> String {
        let mut out = String::new();
        for rec in &self.records {
            out.push_str(&rec.to_json_line());
            out.push('\n');
        }
        out
    }

    /// Appends the serialized JSONL representation of this chain to `path`.
    pub fn append_to_file(&self, path: &Path) -> Result<(), LcError> {
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
            .map_err(|e| {
                LcError::Io(format!(
                    "failed to open audit file '{}' for append: {e}",
                    path.display()
                ))
            })?;

        file.write_all(self.to_jsonl().as_bytes()).map_err(|e| {
            LcError::Io(format!(
                "failed to append audit records to '{}': {e}",
                path.display()
            ))
        })?;

        Ok(())
    }

    /// Loads a JSONL audit file from `path`, parses all records, and verifies the full chain.
    pub fn load_and_verify_file(path: &Path) -> Result<Self, LcError> {
        let contents = fs::read_to_string(path).map_err(|e| {
            LcError::Io(format!(
                "failed to read audit file '{}': {e}",
                path.display()
            ))
        })?;

        let mut records = Vec::new();
        for (line_idx, raw_line) in contents.lines().enumerate() {
            let trimmed = raw_line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let rec = parse_audit_record_json(trimmed).map_err(|e| {
                LcError::AuditTampered(format!("line {}: {e}", line_idx + 1))
            })?;
            records.push(rec);
        }

        let chain = Self { records };
        chain.verify_all()?;
        Ok(chain)
    }

    /// Loads and verifies an existing audit file, or creates parent directories and returns an
    /// empty chain if `path` does not exist or contains only whitespace.
    pub fn load_or_create(path: &Path) -> Result<Self, LcError> {
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent).map_err(|e| {
                    LcError::Io(format!(
                        "failed to create audit parent directory '{}': {e}",
                        parent.display()
                    ))
                })?;
            }
        }

        if !path.exists() {
            return Ok(Self::new());
        }

        let contents = fs::read_to_string(path).map_err(|e| {
            LcError::Io(format!(
                "failed to read audit file '{}': {e}",
                path.display()
            ))
        })?;

        if contents.trim().is_empty() {
            return Ok(Self::new());
        }

        Self::load_and_verify_file(path)
    }

    /// Appends a single record as a compact JSON line to `path`, flushing and syncing to disk.
    pub fn append_single_to_file(record: &AuditRecord, path: &Path) -> Result<(), LcError> {
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent).map_err(|e| {
                    LcError::Io(format!(
                        "failed to create audit parent directory '{}': {e}",
                        parent.display()
                    ))
                })?;
            }
        }

        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
            .map_err(|e| {
                LcError::Io(format!(
                    "failed to open audit file '{}' for append: {e}",
                    path.display()
                ))
            })?;

        let mut line = record.to_json_line();
        line.push('\n');
        file.write_all(line.as_bytes()).map_err(|e| {
            LcError::Io(format!(
                "failed to write audit record to '{}': {e}",
                path.display()
            ))
        })?;
        file.flush().map_err(|e| {
            LcError::Io(format!(
                "failed to flush audit file '{}': {e}",
                path.display()
            ))
        })?;
        file.sync_all().map_err(|e| {
            LcError::Io(format!(
                "failed to sync audit file '{}': {e}",
                path.display()
            ))
        })?;

        Ok(())
    }

    /// Computes a new hash-linked record, durably appends it to `path`, and only then commits it
    /// to in-memory state so memory remains consistent if disk persistence fails.
    pub fn append_persisted(
        &mut self,
        ctx: &TraceContext,
        timestamp_ms: u64,
        event_type: impl Into<String>,
        payload: impl Into<String>,
        path: &Path,
    ) -> Result<&AuditRecord, LcError> {
        let seq = self.records.len() as u64;
        let event_type = event_type.into();
        let payload = payload.into();
        let prev_hash = self.head_hash().to_string();
        let event_hash = compute_event_hash(
            seq,
            timestamp_ms,
            &ctx.trace_id,
            &ctx.task_id,
            &event_type,
            &payload,
            &prev_hash,
        );

        let record = AuditRecord {
            seq,
            timestamp_ms,
            trace_id: ctx.trace_id.clone(),
            task_id: ctx.task_id.clone(),
            event_type,
            payload,
            prev_hash,
            event_hash,
        };

        Self::append_single_to_file(&record, path)?;
        self.records.push(record);

        // Safe because we just pushed an element above.
        Ok(&self.records[self.records.len() - 1])
    }
}

/// Minimal strict cursor-based parser for a single JSONL [`AuditRecord`] object.
struct JsonCursor<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> JsonCursor<'a> {
    fn new(input: &'a str) -> Self {
        Self {
            bytes: input.as_bytes(),
            pos: 0,
        }
    }

    fn skip_ws(&mut self) {
        while let Some(&b) = self.bytes.get(self.pos) {
            if matches!(b, b' ' | b'\t' | b'\r' | b'\n') {
                self.pos += 1;
            } else {
                break;
            }
        }
    }

    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    fn expect_byte(&mut self, expected: u8) -> Result<(), String> {
        self.skip_ws();
        match self.bytes.get(self.pos).copied() {
            Some(b) if b == expected => {
                self.pos += 1;
                Ok(())
            }
            Some(b) => Err(format!(
                "expected '{}', found '{}'",
                expected as char, b as char
            )),
            None => Err(format!(
                "unexpected EOF waiting for '{}'",
                expected as char
            )),
        }
    }

    fn parse_u64(&mut self) -> Result<u64, String> {
        self.skip_ws();
        let start = self.pos;
        while let Some(&b) = self.bytes.get(self.pos) {
            if b.is_ascii_digit() {
                self.pos += 1;
            } else {
                break;
            }
        }
        if self.pos == start {
            return Err("expected unsigned integer".to_string());
        }
        let slice = std::str::from_utf8(&self.bytes[start..self.pos])
            .map_err(|_| "invalid UTF-8 in integer".to_string())?;
        slice
            .parse::<u64>()
            .map_err(|e| format!("invalid u64 '{slice}': {e}"))
    }

    fn parse_hex4(&mut self) -> Result<u16, String> {
        let end = self
            .pos
            .checked_add(4)
            .ok_or_else(|| "overflow while reading \\u escape".to_string())?;
        let slice = self
            .bytes
            .get(self.pos..end)
            .ok_or_else(|| "truncated \\u escape".to_string())?;
        let hex_str =
            std::str::from_utf8(slice).map_err(|_| "invalid UTF-8 in \\u escape".to_string())?;
        let val = u16::from_str_radix(hex_str, 16)
            .map_err(|_| format!("invalid hex escape '\\u{hex_str}'"))?;
        self.pos = end;
        Ok(val)
    }

    fn parse_string(&mut self) -> Result<String, String> {
        self.expect_byte(b'"')?;
        let mut out = String::new();

        while let Some(&b) = self.bytes.get(self.pos) {
            match b {
                b'"' => {
                    self.pos += 1;
                    return Ok(out);
                }
                b'\\' => {
                    self.pos += 1;
                    let esc = self
                        .bytes
                        .get(self.pos)
                        .copied()
                        .ok_or_else(|| "truncated escape sequence".to_string())?;
                    self.pos += 1;
                    match esc {
                        b'"' => out.push('"'),
                        b'\\' => out.push('\\'),
                        b'/' => out.push('/'),
                        b'b' => out.push('\u{0008}'),
                        b'f' => out.push('\u{000c}'),
                        b'n' => out.push('\n'),
                        b'r' => out.push('\r'),
                        b't' => out.push('\t'),
                        b'u' => {
                            let code = self.parse_hex4()?;
                            if (0xD800..=0xDBFF).contains(&code) {
                                // High surrogate: require trailing \uXXXX low surrogate.
                                if self.bytes.get(self.pos..self.pos + 2) != Some(b"\\u") {
                                    return Err("missing low surrogate escape".to_string());
                                }
                                self.pos += 2;
                                let low = self.parse_hex4()?;
                                if !(0xDC00..=0xDFFF).contains(&low) {
                                    return Err("invalid low surrogate value".to_string());
                                }
                                let scalar = 0x10000
                                    + (((code as u32 - 0xD800) << 10) | (low as u32 - 0xDC00));
                                let ch = char::from_u32(scalar)
                                    .ok_or_else(|| "invalid Unicode scalar value".to_string())?;
                                out.push(ch);
                            } else {
                                let ch = char::from_u32(code as u32)
                                    .ok_or_else(|| format!("invalid Unicode escape \\u{code:04x}"))?;
                                out.push(ch);
                            }
                        }
                        other => return Err(format!("unsupported escape '\\{}'", other as char)),
                    }
                }
                0x00..=0x1F => {
                    return Err("unescaped control character in JSON string".to_string());
                }
                _ => {
                    // Decode one full UTF-8 character safely from `self.bytes[self.pos..]`.
                    let rest = std::str::from_utf8(&self.bytes[self.pos..])
                        .map_err(|_| "invalid UTF-8 in JSON string".to_string())?;
                    let ch = rest
                        .chars()
                        .next()
                        .ok_or_else(|| "unexpected EOF in JSON string".to_string())?;
                    out.push(ch);
                    self.pos += ch.len_utf8();
                }
            }
        }

        Err("unterminated JSON string".to_string())
    }
}

fn parse_audit_record_json(line: &str) -> Result<AuditRecord, String> {
    let mut cursor = JsonCursor::new(line);
    cursor.expect_byte(b'{')?;

    let mut seq: Option<u64> = None;
    let mut timestamp_ms: Option<u64> = None;
    let mut trace_id: Option<String> = None;
    let mut task_id: Option<String> = None;
    let mut event_type: Option<String> = None;
    let mut payload: Option<String> = None;
    let mut prev_hash: Option<String> = None;
    let mut event_hash: Option<String> = None;

    cursor.skip_ws();
    if cursor.peek() == Some(b'}') {
        return Err("empty audit JSON object".to_string());
    }

    loop {
        let key = cursor.parse_string()?;
        cursor.expect_byte(b':')?;

        match key.as_str() {
            "seq" => {
                if seq.replace(cursor.parse_u64()?).is_some() {
                    return Err("duplicate field 'seq'".to_string());
                }
            }
            "timestamp_ms" => {
                if timestamp_ms.replace(cursor.parse_u64()?).is_some() {
                    return Err("duplicate field 'timestamp_ms'".to_string());
                }
            }
            "trace_id" => {
                if trace_id.replace(cursor.parse_string()?).is_some() {
                    return Err("duplicate field 'trace_id'".to_string());
                }
            }
            "task_id" => {
                if task_id.replace(cursor.parse_string()?).is_some() {
                    return Err("duplicate field 'task_id'".to_string());
                }
            }
            "event_type" => {
                if event_type.replace(cursor.parse_string()?).is_some() {
                    return Err("duplicate field 'event_type'".to_string());
                }
            }
            "payload" => {
                if payload.replace(cursor.parse_string()?).is_some() {
                    return Err("duplicate field 'payload'".to_string());
                }
            }
            "prev_hash" => {
                if prev_hash.replace(cursor.parse_string()?).is_some() {
                    return Err("duplicate field 'prev_hash'".to_string());
                }
            }
            "event_hash" => {
                if event_hash.replace(cursor.parse_string()?).is_some() {
                    return Err("duplicate field 'event_hash'".to_string());
                }
            }
            unknown => return Err(format!("unexpected field '{unknown}'")),
        }

        cursor.skip_ws();
        match cursor.peek() {
            Some(b',') => {
                cursor.pos += 1;
            }
            Some(b'}') => {
                cursor.pos += 1;
                break;
            }
            Some(other) => {
                return Err(format!(
                    "expected ',' or '}}', found '{}'",
                    other as char
                ));
            }
            None => return Err("unexpected EOF in audit JSON object".to_string()),
        }
    }

    cursor.skip_ws();
    if cursor.pos != cursor.bytes.len() {
        return Err("trailing content after JSON object".to_string());
    }

    Ok(AuditRecord {
        seq: seq.ok_or_else(|| "missing field 'seq'".to_string())?,
        timestamp_ms: timestamp_ms.ok_or_else(|| "missing field 'timestamp_ms'".to_string())?,
        trace_id: trace_id.ok_or_else(|| "missing field 'trace_id'".to_string())?,
        task_id: task_id.ok_or_else(|| "missing field 'task_id'".to_string())?,
        event_type: event_type.ok_or_else(|| "missing field 'event_type'".to_string())?,
        payload: payload.ok_or_else(|| "missing field 'payload'".to_string())?,
        prev_hash: prev_hash.ok_or_else(|| "missing field 'prev_hash'".to_string())?,
        event_hash: event_hash.ok_or_else(|| "missing field 'event_hash'".to_string())?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn unique_temp_path(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock after unix epoch")
            .as_nanos();
        std::env::temp_dir().join(format!(
            "lc_audit_{label}_{}_{}.jsonl",
            std::process::id(),
            nanos
        ))
    }

    fn build_sample_chain() -> AuditChain {
        let mut chain = AuditChain::new();
        let ctx1 = TraceContext::new("tr-001", "task-1");
        let ctx2 = TraceContext::new("tr-001", "task-2");
        let ctx3 = TraceContext::new("tr-002", "task-3");
        chain.append(&ctx1, 1_700_000_000_001, "task.created", "init");
        chain.append(&ctx2, 1_700_000_000_002, "tool.called", "fs.read");
        chain.append(&ctx3, 1_700_000_000_003, "task.completed", "ok");
        chain
    }

    #[test]
    fn test_valid_chain_passes_verification() {
        let chain = build_sample_chain();
        assert_eq!(chain.records().len(), 3);
        assert_eq!(chain.records()[0].prev_hash, GENESIS_PREV_HASH);
        assert_eq!(chain.records()[1].prev_hash, chain.records()[0].event_hash);
        assert_eq!(chain.records()[2].prev_hash, chain.records()[1].event_hash);
        assert_eq!(chain.head_hash(), chain.records()[2].event_hash.as_str());
        assert!(chain.verify_all().is_ok());
    }

    #[test]
    fn test_empty_chain_uses_genesis_head() {
        let chain = AuditChain::new();
        assert!(chain.records().is_empty());
        assert_eq!(chain.head_hash(), GENESIS_PREV_HASH);
        assert!(chain.verify_all().is_ok());
    }

    #[test]
    fn test_single_byte_payload_tamper_detected() {
        let mut chain = build_sample_chain();
        chain.records[1].payload = "fs.read!".to_string();
        let err = chain.verify_all().expect_err("payload tamper must fail");
        assert!(matches!(err, LcError::AuditTampered(_)));
    }

    #[test]
    fn test_broken_prev_hash_detected() {
        let mut chain = build_sample_chain();
        chain.records[2].prev_hash = GENESIS_PREV_HASH.to_string();
        let err = chain.verify_all().expect_err("broken prev_hash must fail");
        assert!(matches!(err, LcError::AuditTampered(_)));
    }

    #[test]
    fn test_deleted_middle_record_detected() {
        let mut chain = build_sample_chain();
        chain.records.remove(1);
        let err = chain.verify_all().expect_err("deleted record must fail");
        assert!(matches!(err, LcError::AuditTampered(_)));
    }

    #[test]
    fn test_compute_event_hash_prevents_boundary_collision() {
        let h1 = compute_event_hash(0, 1, "ab", "c", "ev", "p", GENESIS_PREV_HASH);
        let h2 = compute_event_hash(0, 1, "a", "bc", "ev", "p", GENESIS_PREV_HASH);
        assert_ne!(h1, h2);
    }

    #[test]
    fn test_jsonl_special_char_roundtrip() {
        let mut chain = AuditChain::new();
        let ctx = TraceContext::new("tr-\"1\"\\x", "task-\n2\t");
        let tricky = "line1\nline2\r\nquote:\"backslash:\\tab:\tctrl:\x01";
        chain.append(&ctx, 42, "event\"\\type\n", tricky);

        let jsonl = chain.to_jsonl();
        assert_eq!(jsonl.lines().count(), 1);
        let parsed = parse_audit_record_json(jsonl.trim()).expect("must parse escaped JSONL");
        assert_eq!(parsed, chain.records()[0]);
    }

    #[test]
    fn test_file_append_load_and_tamper_detection() {
        let path = unique_temp_path("roundtrip");
        let chain = build_sample_chain();

        chain.append_to_file(&path).expect("append should succeed");
        let loaded =
            AuditChain::load_and_verify_file(&path).expect("valid file should verify");
        assert_eq!(loaded, chain);

        // Tamper with a single byte in the serialized file.
        let mut raw = fs::read_to_string(&path).expect("read temp audit file");
        raw = raw.replacen("\"fs.read\"", "\"fs.xead\"", 1);
        fs::write(&path, raw).expect("write tampered audit file");

        let err = AuditChain::load_and_verify_file(&path)
            .expect_err("tampered audit file must fail verification");
        assert!(matches!(err, LcError::AuditTampered(_)));

        let _ = fs::remove_file(&path);
    }

    #[test]
    fn test_load_or_create_creates_parent_and_returns_empty_when_missing() {
        let base_dir = unique_temp_path("parent_dir");
        let path = base_dir.join("nested").join("audit.jsonl");

        assert!(!base_dir.exists());
        let chain = AuditChain::load_or_create(&path).expect("load_or_create should succeed");
        assert!(chain.records().is_empty());
        assert!(path.parent().expect("parent exists").is_dir());

        let _ = fs::remove_dir_all(&base_dir);
    }

    #[test]
    fn test_append_persisted_across_sessions_and_verify() {
        let base_dir = unique_temp_path("persisted_sessions");
        let path = base_dir.join("logs").join("audit.jsonl");

        let mut session1 =
            AuditChain::load_or_create(&path).expect("session 1 load_or_create should succeed");
        let ctx1 = TraceContext::new("tr-s1", "task-1");
        let rec0 = session1
            .append_persisted(&ctx1, 100, "task.created", "s1-init", &path)
            .expect("session 1 append should succeed")
            .clone();
        assert_eq!(rec0.seq, 0);

        let mut session2 =
            AuditChain::load_or_create(&path).expect("session 2 load_or_create should succeed");
        assert_eq!(session2.records().len(), 1);
        assert_eq!(session2.records()[0], rec0);

        let ctx2 = TraceContext::new("tr-s2", "task-2");
        let rec1 = session2
            .append_persisted(&ctx2, 200, "task.completed", "s2-done", &path)
            .expect("session 2 append should succeed")
            .clone();
        assert_eq!(rec1.seq, 1);
        assert_eq!(rec1.prev_hash, rec0.event_hash);

        let reloaded =
            AuditChain::load_or_create(&path).expect("final load_or_create should succeed");
        assert_eq!(reloaded.records().len(), 2);
        assert_eq!(reloaded, session2);
        assert!(reloaded.verify_all().is_ok());

        let _ = fs::remove_dir_all(&base_dir);
    }

    #[test]
    fn test_load_or_create_detects_single_byte_tamper() {
        let base_dir = unique_temp_path("tamper_load_or_create");
        let path = base_dir.join("audit.jsonl");

        let mut chain = AuditChain::load_or_create(&path).expect("initial load_or_create");
        let ctx = TraceContext::new("tr-tamper", "task-1");
        chain
            .append_persisted(&ctx, 500, "tool.called", "safe-payload", &path)
            .expect("append_persisted should succeed");

        let mut raw = fs::read_to_string(&path).expect("read audit file");
        raw = raw.replacen("safe-payload", "xafe-payload", 1);
        fs::write(&path, raw).expect("write tampered audit file");

        let err = AuditChain::load_or_create(&path)
            .expect_err("tampered persisted file must fail closed");
        assert!(matches!(err, LcError::AuditTampered(_)));

        let _ = fs::remove_dir_all(&base_dir);
    }
}
