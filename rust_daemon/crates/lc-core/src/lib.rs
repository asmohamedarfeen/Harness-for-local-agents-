//! Core primitives for the LocalCodex sovereign Rust daemon (`lc-core`).
//!
//! Uses only the Rust standard library to remain 100% offline-buildable with zero external crates.

use std::error::Error;
use std::fmt;
use std::fs;
use std::path::Path;
use std::time::Instant;

/// Distributed trace correlation context carried across daemon operations.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TraceContext {
    pub trace_id: String,
    pub task_id: String,
    pub worker_id: Option<String>,
}

impl TraceContext {
    /// Creates a new `TraceContext` with no assigned worker.
    pub fn new(trace_id: impl Into<String>, task_id: impl Into<String>) -> Self {
        Self {
            trace_id: trace_id.into(),
            task_id: task_id.into(),
            worker_id: None,
        }
    }

    /// Attaches a worker identifier to this `TraceContext`.
    pub fn with_worker(mut self, worker_id: impl Into<String>) -> Self {
        self.worker_id = Some(worker_id.into());
        self
    }
}

/// Structured error type shared across LocalCodex Rust crates.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LcError {
    /// Configuration or hardware profile error.
    Config(String),
    /// Violation of sovereign zero-egress policy.
    SovereigntyViolation(String),
    /// Integrity or hash-chain failure in audit logs.
    AuditTampered(String),
    /// Action denied by RBAC or tool policy.
    PolicyDenied(String),
    /// Filesystem or I/O failure.
    Io(String),
    /// Invalid caller input.
    InvalidInput(String),
}

impl fmt::Display for LcError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Config(msg) => write!(f, "config error: {msg}"),
            Self::SovereigntyViolation(msg) => write!(f, "sovereignty violation: {msg}"),
            Self::AuditTampered(msg) => write!(f, "audit tampered: {msg}"),
            Self::PolicyDenied(msg) => write!(f, "policy denied: {msg}"),
            Self::Io(msg) => write!(f, "io error: {msg}"),
            Self::InvalidInput(msg) => write!(f, "invalid input: {msg}"),
        }
    }
}

impl Error for LcError {}

/// Escapes a string for safe embedding inside a JSON string literal.
///
/// Escapes `\`, `"`, `\n`, `\r`, `\t`, and any ASCII control character `< 0x20`.
pub fn escape_json(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                use std::fmt::Write;
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out
}

/// Formats a structured single-line JSON log record.
pub fn format_log_json(
    level: &str,
    component: &str,
    event: &str,
    ctx: &TraceContext,
    message: &str,
) -> String {
    let worker_field = match &ctx.worker_id {
        Some(worker_id) => format!("\"{}\"", escape_json(worker_id)),
        None => "null".to_string(),
    };

    format!(
        "{{\"level\":\"{}\",\"component\":\"{}\",\"event\":\"{}\",\"trace_id\":\"{}\",\"task_id\":\"{}\",\"worker_id\":{},\"message\":\"{}\"}}",
        escape_json(level),
        escape_json(component),
        escape_json(event),
        escape_json(&ctx.trace_id),
        escape_json(&ctx.task_id),
        worker_field,
        escape_json(message),
    )
}

/// Completed timing measurement produced by [`TimingSpan::finish`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpanRecord {
    pub name: String,
    pub elapsed_ms: u128,
}

/// Monotonic elapsed-time measurement span.
#[derive(Debug)]
pub struct TimingSpan {
    name: String,
    started_at: Instant,
}

impl TimingSpan {
    /// Starts a new timing span with the given name.
    pub fn start(name: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            started_at: Instant::now(),
        }
    }

    /// Returns the name of this span.
    pub fn name(&self) -> &str {
        &self.name
    }

    /// Returns elapsed wall time in milliseconds since [`TimingSpan::start`].
    pub fn elapsed_ms(&self) -> u128 {
        self.started_at.elapsed().as_millis()
    }

    /// Finishes the span and returns its recorded duration.
    pub fn finish(self) -> SpanRecord {
        SpanRecord {
            elapsed_ms: self.started_at.elapsed().as_millis(),
            name: self.name,
        }
    }
}

/// Minimal hardware profile summary parsed from `config/profiles/*.yaml`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProfileSummary {
    pub profile_id: String,
    pub backend: String,
    pub swap_policy: String,
    pub max_concurrency: Option<u32>,
}

/// Strips an inline YAML comment outside of single/double quotes and trims whitespace.
fn strip_yaml_comment(raw: &str) -> &str {
    let mut in_single = false;
    let mut in_double = false;
    let mut prev_escaped = false;

    for (idx, ch) in raw.char_indices() {
        match ch {
            '\'' if !in_double => in_single = !in_single,
            '"' if !in_single && !prev_escaped => in_double = !in_double,
            '#' if !in_single && !in_double => return raw[..idx].trim(),
            _ => {}
        }
        prev_escaped = in_double && ch == '\\' && !prev_escaped;
    }

    raw.trim()
}

/// Removes matching surrounding single or double quotes from a YAML scalar.
fn unquote_yaml(value: &str) -> String {
    let trimmed = value.trim();
    if trimmed.len() >= 2
        && ((trimmed.starts_with('"') && trimmed.ends_with('"'))
            || (trimmed.starts_with('\'') && trimmed.ends_with('\'')))
    {
        trimmed[1..trimmed.len() - 1].to_string()
    } else {
        trimmed.to_string()
    }
}

/// Parses a [`ProfileSummary`] from a YAML hardware profile string without external crates.
pub fn parse_profile_summary(yaml: &str) -> Result<ProfileSummary, LcError> {
    let mut profile_id: Option<String> = None;
    let mut backend: Option<String> = None;
    let mut swap_policy: Option<String> = None;
    let mut max_concurrency: Option<u32> = None;
    let mut in_hardware_section = false;

    for raw_line in yaml.lines() {
        let stripped = strip_yaml_comment(raw_line);
        if stripped.is_empty() {
            continue;
        }

        let indent = raw_line.chars().take_while(|c| *c == ' ').count();
        if indent == 0 {
            if let Some(rest) = stripped.strip_prefix("hardware:") {
                if rest.trim().is_empty() {
                    in_hardware_section = true;
                    continue;
                }
            }
            in_hardware_section = false;

            if let Some((key, value)) = stripped.split_once(':') {
                if key.trim() == "profile_id" {
                    let parsed = unquote_yaml(value);
                    if !parsed.is_empty() {
                        profile_id = Some(parsed);
                    }
                }
            }
            continue;
        }

        if in_hardware_section {
            if let Some((key, value)) = stripped.split_once(':') {
                let key = key.trim();
                let val_str = unquote_yaml(value);
                match key {
                    "backend" if !val_str.is_empty() => backend = Some(val_str),
                    "swap_policy" if !val_str.is_empty() => swap_policy = Some(val_str),
                    "max_concurrency" if !val_str.is_empty() => {
                        let parsed = val_str.parse::<u32>().map_err(|e| {
                            LcError::Config(format!("invalid max_concurrency '{val_str}': {e}"))
                        })?;
                        max_concurrency = Some(parsed);
                    }
                    _ => {}
                }
            }
        }
    }

    let profile_id =
        profile_id.ok_or_else(|| LcError::Config("missing required field: profile_id".into()))?;
    let backend = backend
        .ok_or_else(|| LcError::Config("missing required field: hardware.backend".into()))?;
    let swap_policy = swap_policy
        .ok_or_else(|| LcError::Config("missing required field: hardware.swap_policy".into()))?;

    Ok(ProfileSummary {
        profile_id,
        backend,
        swap_policy,
        max_concurrency,
    })
}

/// Loads and parses a [`ProfileSummary`] from a YAML file path on disk.
pub fn load_profile_summary(path: &Path) -> Result<ProfileSummary, LcError> {
    let content = fs::read_to_string(path)
        .map_err(|e| LcError::Io(format!("failed to read profile '{}': {e}", path.display())))?;
    parse_profile_summary(&content)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::thread;
    use std::time::Duration;

    #[test]
    fn test_escape_json_special_and_control_chars() {
        let raw = "a\\b\"c\nd\re\tf\x00\x08\x1f";
        let escaped = escape_json(raw);
        assert_eq!(escaped, "a\\\\b\\\"c\\nd\\re\\tf\\u0000\\u0008\\u001f");
    }

    #[test]
    fn test_format_log_json_with_and_without_worker() {
        let ctx_no_worker = TraceContext::new("tr-1", "task-42");
        let line_no_worker = format_log_json("INFO", "lc-core", "startup", &ctx_no_worker, "ok");
        assert!(!line_no_worker.contains('\n'));
        assert_eq!(
            line_no_worker,
            "{\"level\":\"INFO\",\"component\":\"lc-core\",\"event\":\"startup\",\"trace_id\":\"tr-1\",\"task_id\":\"task-42\",\"worker_id\":null,\"message\":\"ok\"}"
        );

        let ctx_worker = ctx_no_worker.with_worker("worker-\"a\"\n1");
        let line_worker =
            format_log_json("WARN", "lc-core", "retry", &ctx_worker, "retrying \"now\"");
        assert!(!line_worker.contains('\n'));
        assert!(line_worker.contains("\"worker_id\":\"worker-\\\"a\\\"\\n1\""));
        assert!(line_worker.contains("\"message\":\"retrying \\\"now\\\"\""));
    }

    #[test]
    fn test_timing_span() {
        let span = TimingSpan::start("unit-op");
        assert_eq!(span.name(), "unit-op");
        thread::sleep(Duration::from_millis(5));
        let mid = span.elapsed_ms();
        assert!(mid >= 1);
        let record = span.finish();
        assert_eq!(record.name, "unit-op");
        assert!(record.elapsed_ms >= mid);
    }

    #[test]
    fn test_lc_error_display() {
        assert_eq!(LcError::Config("bad".into()).to_string(), "config error: bad");
        assert_eq!(
            LcError::SovereigntyViolation("egress".into()).to_string(),
            "sovereignty violation: egress"
        );
        assert_eq!(
            LcError::AuditTampered("hash mismatch".into()).to_string(),
            "audit tampered: hash mismatch"
        );
        assert_eq!(
            LcError::PolicyDenied("blocked".into()).to_string(),
            "policy denied: blocked"
        );
        assert_eq!(LcError::Io("not found".into()).to_string(), "io error: not found");
        assert_eq!(
            LcError::InvalidInput("empty".into()).to_string(),
            "invalid input: empty"
        );
    }

    #[test]
    fn test_load_real_metal_24gb_profile() {
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../../config/profiles/metal-24gb.yaml");
        let summary = load_profile_summary(&path).expect("metal-24gb.yaml should parse");
        assert_eq!(summary.profile_id, "metal-24gb");
        assert_eq!(summary.backend, "metal");
        assert_eq!(summary.swap_policy, "single_active_heavy");
        assert_eq!(summary.max_concurrency, Some(1));
    }

    #[test]
    fn test_parse_profile_summary_missing_and_invalid_fields() {
        let missing_backend = "profile_id: test\nhardware:\n  swap_policy: none\n";
        assert!(matches!(
            parse_profile_summary(missing_backend),
            Err(LcError::Config(_))
        ));

        let bad_concurrency =
            "profile_id: test\nhardware:\n  backend: cuda\n  swap_policy: none\n  max_concurrency: abc\n";
        assert!(matches!(
            parse_profile_summary(bad_concurrency),
            Err(LcError::Config(_))
        ));
    }
}
