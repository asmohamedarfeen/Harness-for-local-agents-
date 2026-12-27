//! Cross-platform workspace folder access engine, path jail, backup/undo stack,
//! and `/api/workspace*` HTTP handlers for `lc-server`.
//!
//! Built strictly on Rust `std`, `lc-core`, and `lc-policy` with zero external crates.

use std::fs;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use lc_core::{escape_json, LcError, TraceContext};
use lc_policy::Role;

use crate::auth::{extract_json_string, extract_json_u64, role_to_str, JwtClaims};
use crate::routes::{query_param, require_auth, HttpRequest, HttpResponse};
use crate::AppState;

/// Maximum number of file backups retained in the workspace undo stack.
pub const MAX_BACKUPS: usize = 50;

/// Maximum text size (bytes) read from a workspace file or scanned during search.
pub const MAX_FILE_BYTES: usize = 512 * 1024;

/// Default recursion depth for `list_tree`.
pub const DEFAULT_TREE_DEPTH: usize = 2;

/// Default maximum entry count for `list_tree`.
pub const DEFAULT_TREE_MAX_ENTRIES: usize = 400;

/// Default maximum match count for `search_text`.
pub const DEFAULT_SEARCH_MAX_RESULTS: usize = 100;

/// Directories skipped by tree listings and text searches.
const SKIP_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "__pycache__",
    "dist",
    ".venv",
    ".next",
    "build",
];

/// Backup entry pushed before any file write or edit inside the workspace.
///
/// `previous_content == None` indicates the file did not exist prior to the write,
/// so undoing it deletes the newly created file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkspaceBackup {
    pub rel_path: String,
    pub previous_content: Option<String>,
    pub timestamp_ms: u64,
}

/// Single file or directory entry returned by [`list_tree`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TreeEntry {
    pub name: String,
    pub path: String,
    pub kind: &'static str,
    pub size_bytes: u64,
}

/// Result returned by [`read_file_text`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileReadResult {
    pub path: String,
    pub content: String,
    pub size_bytes: u64,
    pub language: &'static str,
    pub truncated: bool,
}

/// Result returned by [`write_file_with_backup`] and [`edit_file_with_backup`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileWriteResult {
    pub path: String,
    pub size_bytes: u64,
    pub backed_up: bool,
}

/// Single search hit returned by [`search_text`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SearchMatch {
    pub path: String,
    pub line: usize,
    pub text: String,
}

/// Result returned by [`undo_last_backup`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UndoResult {
    pub restored: bool,
    pub path: Option<String>,
    pub action: &'static str,
    pub remaining_backups: usize,
}

/// Strips Windows extended-length verbatim prefixes (`\\?\`) for clean cross-platform display.
pub fn display_path(path: &Path) -> String {
    let raw = path.to_string_lossy();
    if let Some(stripped) = raw.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{stripped}")
    } else if let Some(stripped) = raw.strip_prefix(r"\\?\") {
        stripped.to_string()
    } else {
        raw.to_string()
    }
}

fn folder_name(path: &Path) -> String {
    path.file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| display_path(path))
}

fn should_skip_dir(name: &str) -> bool {
    SKIP_DIRS.iter().any(|d| d.eq_ignore_ascii_case(name))
}

/// Checks whether a normalized forward-slash relative path targets a sensitive file.
pub fn is_sensitive_rel_path(rel_slash: &str) -> bool {
    let lower = rel_slash.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return false;
    }

    if lower == ".git/config"
        || lower.ends_with("/.git/config")
        || lower == ".git/credentials"
        || lower.ends_with("/.git/credentials")
    {
        return true;
    }

    for segment in lower.split('/') {
        if segment == ".ssh" {
            return true;
        }
    }

    let basename = lower.rsplit('/').next().unwrap_or(lower.as_str());
    if basename == ".env.example" {
        return false;
    }
    if basename == ".env" || basename.starts_with(".env.") {
        return true;
    }
    if basename.ends_with(".pem") || basename.ends_with(".key") || basename.ends_with(".pfx") {
        return true;
    }
    matches!(
        basename,
        "id_rsa"
            | "id_dsa"
            | "id_ecdsa"
            | "id_ed25519"
            | "credentials.json"
            | "secrets.json"
            | "service-account.json"
            | ".netrc"
            | ".npmrc"
            | ".pypirc"
    )
}

fn has_windows_drive_prefix(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':'
}

fn normalize_relative_components(rel_path: &str) -> Result<(Vec<String>, String), LcError> {
    if rel_path.contains('\0') {
        return Err(LcError::PolicyDenied("path contains null byte".into()));
    }
    let replaced = rel_path.trim().replace('\\', "/");
    if replaced.starts_with('/') || has_windows_drive_prefix(&replaced) || Path::new(rel_path.trim()).is_absolute() {
        return Err(LcError::PolicyDenied(
            "absolute paths are not allowed inside workspace".into(),
        ));
    }

    let mut parts: Vec<String> = Vec::new();
    for seg in replaced.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            return Err(LcError::PolicyDenied(
                "path traversal ('..') is forbidden".into(),
            ));
        }
        parts.push(seg.to_string());
    }

    let normalized = parts.join("/");
    if is_sensitive_rel_path(&normalized) {
        return Err(LcError::PolicyDenied(format!(
            "access to sensitive path '{}' is denied",
            normalized
        )));
    }
    Ok((parts, normalized))
}

/// Resolves `rel_path` strictly inside `root`, rejecting traversal, symlink escapes,
/// and sensitive files.
///
/// Always returns `(canonical_or_jailed_abs_path, forward_slash_rel_path)`.
pub fn resolve_jailed_path(
    root: &Path,
    rel_path: &str,
    allow_create: bool,
) -> Result<(PathBuf, String), LcError> {
    let canon_root = fs::canonicalize(root)
        .map_err(|e| LcError::InvalidInput(format!("workspace root unavailable: {e}")))?;
    let (parts, norm_rel) = normalize_relative_components(rel_path)?;

    let mut candidate = canon_root.clone();
    for part in &parts {
        candidate.push(part);
    }

    if parts.is_empty() {
        return Ok((canon_root, String::new()));
    }

    // If the target already exists (or is a symlink), canonicalize it directly.
    if fs::symlink_metadata(&candidate).is_ok() {
        let canon_target = fs::canonicalize(&candidate).map_err(|e| {
            LcError::InvalidInput(format!("cannot resolve path '{norm_rel}': {e}"))
        })?;
        if !canon_target.starts_with(&canon_root) {
            return Err(LcError::PolicyDenied(
                "resolved path escapes workspace root".into(),
            ));
        }
        let verified_rel = canon_target
            .strip_prefix(&canon_root)
            .map(|p| {
                p.components()
                    .filter_map(|c| match c {
                        Component::Normal(s) => Some(s.to_string_lossy().to_string()),
                        _ => None,
                    })
                    .collect::<Vec<_>>()
                    .join("/")
            })
            .unwrap_or(norm_rel.clone());
        if is_sensitive_rel_path(&verified_rel) {
            return Err(LcError::PolicyDenied(format!(
                "access to sensitive path '{}' is denied",
                verified_rel
            )));
        }
        return Ok((canon_target, norm_rel));
    }

    if !allow_create {
        return Err(LcError::InvalidInput(format!("path not found: {norm_rel}")));
    }

    // Find the deepest existing ancestor directory and verify it stays inside `canon_root`.
    let mut existing = candidate.clone();
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    while fs::symlink_metadata(&existing).is_err() {
        match (existing.file_name(), existing.parent()) {
            (Some(name), Some(parent)) => {
                tail.push(name.to_os_string());
                existing = parent.to_path_buf();
            }
            _ => {
                return Err(LcError::PolicyDenied(
                    "path escapes workspace root".into(),
                ));
            }
        }
    }

    let canon_ancestor = fs::canonicalize(&existing).map_err(|e| {
        LcError::InvalidInput(format!("cannot resolve parent directory: {e}"))
    })?;
    if !canon_ancestor.starts_with(&canon_root) {
        return Err(LcError::PolicyDenied(
            "target parent directory escapes workspace root".into(),
        ));
    }

    let mut final_path = canon_ancestor;
    for name in tail.into_iter().rev() {
        final_path.push(name);
    }
    if !final_path.starts_with(&canon_root) {
        return Err(LcError::PolicyDenied(
            "target path escapes workspace root".into(),
        ));
    }

    Ok((final_path, norm_rel))
}

fn push_backup(backups: &mut Vec<WorkspaceBackup>, entry: WorkspaceBackup) {
    if backups.len() >= MAX_BACKUPS {
        backups.remove(0);
    }
    backups.push(entry);
}

fn has_backup_for(backups: &[WorkspaceBackup], rel_path: &str) -> bool {
    backups.iter().any(|b| b.rel_path == rel_path)
}

/// Detects a simple language identifier from a file extension.
pub fn detect_language(path: &str) -> &'static str {
    let lower = path.to_ascii_lowercase();
    if let Some((_, ext)) = lower.rsplit_once('.') {
        match ext {
            "rs" => "rust",
            "py" => "python",
            "js" | "mjs" | "cjs" => "javascript",
            "ts" | "mts" | "cts" => "typescript",
            "tsx" => "tsx",
            "jsx" => "jsx",
            "json" => "json",
            "yaml" | "yml" => "yaml",
            "toml" => "toml",
            "md" => "markdown",
            "html" | "htm" => "html",
            "css" => "css",
            "sh" | "bash" | "zsh" => "shell",
            "ps1" => "powershell",
            "sql" => "sql",
            "xml" => "xml",
            "c" | "h" => "c",
            "cpp" | "hpp" | "cc" => "cpp",
            "go" => "go",
            "java" => "java",
            "txt" | "log" => "text",
            _ => "plaintext",
        }
    } else {
        "plaintext"
    }
}

fn truncate_utf8(input: &str, max_bytes: usize) -> (&str, bool) {
    if input.len() <= max_bytes {
        return (input, false);
    }
    let mut end = max_bytes;
    while end > 0 && !input.is_char_boundary(end) {
        end -= 1;
    }
    (&input[..end], true)
}

/// Lists directory contents inside `root`, dirs first then alphabetical, skipping noisy dirs.
pub fn list_tree(
    root: &Path,
    rel_dir: &str,
    max_depth: usize,
    max_entries: usize,
) -> Result<Vec<TreeEntry>, LcError> {
    let (start_abs, start_rel) = resolve_jailed_path(root, rel_dir, false)?;
    if !start_abs.is_dir() {
        return Err(LcError::InvalidInput(format!(
            "not a directory: {}",
            if start_rel.is_empty() { "." } else { &start_rel }
        )));
    }
    let depth_limit = if max_depth == 0 { 1 } else { max_depth.min(8) };
    let entry_limit = if max_entries == 0 {
        DEFAULT_TREE_MAX_ENTRIES
    } else {
        max_entries.min(2000)
    };
    let mut out = Vec::new();
    collect_tree(&start_abs, &start_rel, 1, depth_limit, entry_limit, &mut out);
    Ok(out)
}

fn collect_tree(
    dir: &Path,
    rel_prefix: &str,
    depth: usize,
    max_depth: usize,
    max_entries: usize,
    out: &mut Vec<TreeEntry>,
) {
    if out.len() >= max_entries {
        return;
    }
    let read_dir = match fs::read_dir(dir) {
        Ok(rd) => rd,
        Err(_) => return,
    };

    let mut items: Vec<(bool, String, PathBuf, u64)> = Vec::new();
    for entry in read_dir.flatten() {
        let path = entry.path();
        let meta = match fs::symlink_metadata(&path) {
            Ok(m) => m,
            Err(_) => continue,
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        let is_dir = meta.is_dir();
        if is_dir && should_skip_dir(&name) {
            continue;
        }
        let size = if is_dir { 0 } else { meta.len() };
        items.push((is_dir, name, path, size));
    }

    // Dirs first, then case-insensitive alphabetical.
    items.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| a.1.to_ascii_lowercase().cmp(&b.1.to_ascii_lowercase()))
            .then_with(|| a.1.cmp(&b.1))
    });

    for (is_dir, name, path, size_bytes) in items {
        if out.len() >= max_entries {
            break;
        }
        let rel = if rel_prefix.is_empty() {
            name.clone()
        } else {
            format!("{rel_prefix}/{name}")
        };
        out.push(TreeEntry {
            name,
            path: rel.clone(),
            kind: if is_dir { "dir" } else { "file" },
            size_bytes,
        });
        if is_dir && depth < max_depth && out.len() < max_entries {
            collect_tree(&path, &rel, depth + 1, max_depth, max_entries, out);
        }
    }
}

/// Reads a UTF-8 text file inside `root`, truncating cleanly at 512 KB.
pub fn read_file_text(root: &Path, rel_path: &str) -> Result<FileReadResult, LcError> {
    if rel_path.trim().is_empty() {
        return Err(LcError::InvalidInput("missing file path".into()));
    }
    let (abs_path, norm_rel) = resolve_jailed_path(root, rel_path, false)?;
    if norm_rel.is_empty() || !abs_path.is_file() {
        return Err(LcError::InvalidInput(format!("not a file: {norm_rel}")));
    }
    let bytes = fs::read(&abs_path)
        .map_err(|e| LcError::Io(format!("failed reading '{norm_rel}': {e}")))?;
    let size_bytes = bytes.len() as u64;
    let text = String::from_utf8(bytes)
        .map_err(|_| LcError::InvalidInput(format!("file '{norm_rel}' is not valid UTF-8 text")))?;
    let (slice, truncated) = truncate_utf8(&text, MAX_FILE_BYTES);
    Ok(FileReadResult {
        language: detect_language(&norm_rel),
        path: norm_rel,
        content: slice.to_string(),
        size_bytes,
        truncated,
    })
}

/// Writes `content` to `rel_path` inside `root` immediately, creating parent directories
/// and pushing a backup entry of the previous content (or `None` if newly created).
pub fn write_file_with_backup(
    root: &Path,
    backups: &mut Vec<WorkspaceBackup>,
    rel_path: &str,
    content: &str,
    now_ms: u64,
) -> Result<FileWriteResult, LcError> {
    if rel_path.trim().is_empty() {
        return Err(LcError::InvalidInput("missing file path".into()));
    }
    let (abs_path, norm_rel) = resolve_jailed_path(root, rel_path, true)?;
    if norm_rel.is_empty() {
        return Err(LcError::InvalidInput("cannot write to workspace root directory".into()));
    }
    if abs_path.is_dir() {
        return Err(LcError::InvalidInput(format!("path is a directory: {norm_rel}")));
    }

    let previous_content = if abs_path.exists() {
        let old = fs::read_to_string(&abs_path).map_err(|e| {
            LcError::InvalidInput(format!(
                "cannot back up existing non-UTF-8 file '{norm_rel}': {e}"
            ))
        })?;
        Some(old)
    } else {
        None
    };

    if let Some(parent) = abs_path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| LcError::Io(format!("failed creating parent directory: {e}")))?;
    }

    push_backup(
        backups,
        WorkspaceBackup {
            rel_path: norm_rel.clone(),
            previous_content,
            timestamp_ms: now_ms,
        },
    );

    fs::write(&abs_path, content.as_bytes())
        .map_err(|e| LcError::Io(format!("failed writing '{norm_rel}': {e}")))?;

    Ok(FileWriteResult {
        path: norm_rel,
        size_bytes: content.len() as u64,
        backed_up: true,
    })
}

/// Replaces the first exact occurrence of `target` with `replacement` in `rel_path`,
/// backing up the original content before writing.
pub fn edit_file_with_backup(
    root: &Path,
    backups: &mut Vec<WorkspaceBackup>,
    rel_path: &str,
    target: &str,
    replacement: &str,
    now_ms: u64,
) -> Result<FileWriteResult, LcError> {
    if target.is_empty() {
        return Err(LcError::InvalidInput("'target' must not be empty".into()));
    }
    let (abs_path, norm_rel) = resolve_jailed_path(root, rel_path, false)?;
    if norm_rel.is_empty() || !abs_path.is_file() {
        return Err(LcError::InvalidInput(format!("not a file: {norm_rel}")));
    }
    let old_content = fs::read_to_string(&abs_path)
        .map_err(|e| LcError::InvalidInput(format!("failed reading '{norm_rel}': {e}")))?;
    if !old_content.contains(target) {
        return Err(LcError::InvalidInput(format!(
            "target text not found in '{norm_rel}'"
        )));
    }
    let updated = old_content.replacen(target, replacement, 1);

    push_backup(
        backups,
        WorkspaceBackup {
            rel_path: norm_rel.clone(),
            previous_content: Some(old_content),
            timestamp_ms: now_ms,
        },
    );

    fs::write(&abs_path, updated.as_bytes())
        .map_err(|e| LcError::Io(format!("failed writing '{norm_rel}': {e}")))?;

    Ok(FileWriteResult {
        path: norm_rel,
        size_bytes: updated.len() as u64,
        backed_up: true,
    })
}

/// Appends `content` to `rel_path` (creating the file if it does not exist),
/// backing up the original content before writing.
pub fn append_file_with_backup(
    root: &Path,
    backups: &mut Vec<WorkspaceBackup>,
    rel_path: &str,
    content: &str,
    now_ms: u64,
) -> Result<FileWriteResult, LcError> {
    if rel_path.trim().is_empty() {
        return Err(LcError::InvalidInput("missing file path".into()));
    }
    let (abs_path, norm_rel) = resolve_jailed_path(root, rel_path, true)?;
    if norm_rel.is_empty() {
        return Err(LcError::InvalidInput("cannot write to workspace root directory".into()));
    }
    if abs_path.is_dir() {
        return Err(LcError::InvalidInput(format!("path is a directory: {norm_rel}")));
    }

    let (previous_content, updated) = if abs_path.exists() {
        let old = fs::read_to_string(&abs_path).map_err(|e| {
            LcError::InvalidInput(format!(
                "cannot back up existing non-UTF-8 file '{norm_rel}': {e}"
            ))
        })?;
        let mut combined = old.clone();
        combined.push_str(content);
        (Some(old), combined)
    } else {
        (None, content.to_string())
    };

    if let Some(parent) = abs_path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| LcError::Io(format!("failed creating parent directory: {e}")))?;
    }

    push_backup(
        backups,
        WorkspaceBackup {
            rel_path: norm_rel.clone(),
            previous_content,
            timestamp_ms: now_ms,
        },
    );

    fs::write(&abs_path, updated.as_bytes())
        .map_err(|e| LcError::Io(format!("failed appending to '{norm_rel}': {e}")))?;

    Ok(FileWriteResult {
        path: norm_rel,
        size_bytes: updated.len() as u64,
        backed_up: true,
    })
}

/// Performs a case-insensitive substring search across UTF-8 files (<= 512 KB) inside `root`.
pub fn search_text(
    root: &Path,
    query: &str,
    rel_dir: &str,
    max_results: usize,
) -> Result<Vec<SearchMatch>, LcError> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Err(LcError::InvalidInput("search query must not be empty".into()));
    }
    let (start_abs, start_rel) = resolve_jailed_path(root, rel_dir, false)?;
    let needle = trimmed.to_ascii_lowercase();
    let limit = if max_results == 0 {
        DEFAULT_SEARCH_MAX_RESULTS
    } else {
        max_results.min(500)
    };
    let mut matches = Vec::new();
    if start_abs.is_file() {
        search_file(&start_abs, &start_rel, &needle, limit, &mut matches);
    } else if start_abs.is_dir() {
        search_dir(&start_abs, &start_rel, &needle, limit, &mut matches);
    }
    Ok(matches)
}

fn search_dir(
    dir: &Path,
    rel_prefix: &str,
    needle_lower: &str,
    max_results: usize,
    out: &mut Vec<SearchMatch>,
) {
    if out.len() >= max_results {
        return;
    }
    let read_dir = match fs::read_dir(dir) {
        Ok(rd) => rd,
        Err(_) => return,
    };
    let mut entries: Vec<(bool, String, PathBuf)> = Vec::new();
    for entry in read_dir.flatten() {
        let path = entry.path();
        let meta = match fs::symlink_metadata(&path) {
            Ok(m) => m,
            Err(_) => continue,
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        let is_dir = meta.is_dir();
        if is_dir && should_skip_dir(&name) {
            continue;
        }
        if !is_dir && meta.len() > MAX_FILE_BYTES as u64 {
            continue;
        }
        entries.push((is_dir, name, path));
    }
    entries.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));

    for (is_dir, name, path) in entries {
        if out.len() >= max_results {
            break;
        }
        let rel = if rel_prefix.is_empty() {
            name
        } else {
            format!("{rel_prefix}/{name}")
        };
        if is_sensitive_rel_path(&rel) {
            continue;
        }
        if is_dir {
            search_dir(&path, &rel, needle_lower, max_results, out);
        } else {
            search_file(&path, &rel, needle_lower, max_results, out);
        }
    }
}

fn search_file(
    abs_path: &Path,
    rel_path: &str,
    needle_lower: &str,
    max_results: usize,
    out: &mut Vec<SearchMatch>,
) {
    if out.len() >= max_results || is_sensitive_rel_path(rel_path) {
        return;
    }
    let bytes = match fs::read(abs_path) {
        Ok(b) if b.len() <= MAX_FILE_BYTES => b,
        _ => return,
    };
    let text = match String::from_utf8(bytes) {
        Ok(t) => t,
        Err(_) => return,
    };
    for (idx, line) in text.lines().enumerate() {
        if line.to_ascii_lowercase().contains(needle_lower) {
            let (trimmed, truncated) = truncate_utf8(line.trim(), 300);
            let snippet = if truncated {
                format!("{trimmed}...")
            } else {
                trimmed.to_string()
            };
            out.push(SearchMatch {
                path: rel_path.to_string(),
                line: idx + 1,
                text: snippet,
            });
            if out.len() >= max_results {
                break;
            }
        }
    }
}

/// Restores the last backup (or last backup matching `target_rel`).
/// Removes newly created files when `previous_content` was `None`.
pub fn undo_last_backup(
    root: &Path,
    backups: &mut Vec<WorkspaceBackup>,
    target_rel: Option<&str>,
) -> Result<UndoResult, LcError> {
    let idx = match target_rel.map(str::trim).filter(|s| !s.is_empty()) {
        Some(target) => {
            let (_, norm_target) = normalize_relative_components(target)?;
            backups.iter().rposition(|b| b.rel_path == norm_target)
        }
        None => backups.len().checked_sub(1),
    };

    let Some(i) = idx else {
        return Ok(UndoResult {
            restored: false,
            path: None,
            action: "none",
            remaining_backups: backups.len(),
        });
    };

    let entry = backups.remove(i);
    let (abs_path, norm_rel) = resolve_jailed_path(root, &entry.rel_path, true)?;
    let action = match entry.previous_content {
        Some(prev) => {
            if let Some(parent) = abs_path.parent() {
                fs::create_dir_all(parent)
                    .map_err(|e| LcError::Io(format!("failed creating parent directory: {e}")))?;
            }
            fs::write(&abs_path, prev.as_bytes())
                .map_err(|e| LcError::Io(format!("failed restoring '{norm_rel}': {e}")))?;
            "restored"
        }
        None => {
            if abs_path.exists() {
                fs::remove_file(&abs_path)
                    .map_err(|e| LcError::Io(format!("failed removing '{norm_rel}': {e}")))?;
            }
            "deleted_new_file"
        }
    };

    Ok(UndoResult {
        restored: true,
        path: Some(norm_rel),
        action,
        remaining_backups: backups.len(),
    })
}

/// Maximum size (bytes) of a file whose UTF-8 content is backed up on delete or rename overwrite.
const MAX_DELETE_BACKUP_BYTES: u64 = 2 * 1024 * 1024;

/// Maximum captured size (bytes) for each of stdout and stderr from [`run_workspace_command`].
const MAX_COMMAND_OUTPUT_BYTES: usize = 16 * 1024;

/// Deletes a file or empty directory strictly inside `root`.
///
/// Rejects empty or workspace-root paths. For a file, backs up its UTF-8 content
/// (when size <= 2 MB and valid UTF-8) via the undo stack before removing it.
/// For a directory, removes it only if empty.
pub fn delete_path_with_backup(
    root: &Path,
    backups: &mut Vec<WorkspaceBackup>,
    rel_path: &str,
    now_ms: u64,
) -> Result<String, LcError> {
    if rel_path.trim().is_empty() {
        return Err(LcError::InvalidInput("missing path to delete".into()));
    }
    let (abs_path, norm_rel) = resolve_jailed_path(root, rel_path, false)?;
    if norm_rel.is_empty() {
        return Err(LcError::InvalidInput(
            "cannot delete workspace root directory".into(),
        ));
    }

    if abs_path.is_file() {
        if let Ok(meta) = fs::metadata(&abs_path) {
            if meta.len() <= MAX_DELETE_BACKUP_BYTES {
                if let Ok(content) = fs::read_to_string(&abs_path) {
                    push_backup(
                        backups,
                        WorkspaceBackup {
                            rel_path: norm_rel.clone(),
                            previous_content: Some(content),
                            timestamp_ms: now_ms,
                        },
                    );
                }
            }
        }
        fs::remove_file(&abs_path)
            .map_err(|e| LcError::Io(format!("failed deleting '{norm_rel}': {e}")))?;
        Ok(norm_rel)
    } else if abs_path.is_dir() {
        fs::remove_dir(&abs_path)
            .map_err(|e| LcError::Io(format!("failed removing directory '{norm_rel}': {e}")))?;
        Ok(norm_rel)
    } else {
        Err(LcError::InvalidInput(format!(
            "path is neither a file nor directory: {norm_rel}"
        )))
    }
}

/// Renames or moves a file or directory strictly inside `root`.
///
/// Rejects moving/renaming the workspace root. Creates parent directories for the
/// destination when needed and backs up an overwritten UTF-8 target file (<= 2 MB).
/// Returns the normalized destination relative path.
pub fn rename_path_jailed(
    root: &Path,
    backups: &mut Vec<WorkspaceBackup>,
    from_rel: &str,
    to_rel: &str,
    now_ms: u64,
) -> Result<String, LcError> {
    if from_rel.trim().is_empty() || to_rel.trim().is_empty() {
        return Err(LcError::InvalidInput(
            "source and destination paths must not be empty".into(),
        ));
    }
    let (from_abs, from_norm) = resolve_jailed_path(root, from_rel, false)?;
    let (to_abs, to_norm) = resolve_jailed_path(root, to_rel, true)?;
    if from_norm.is_empty() || to_norm.is_empty() {
        return Err(LcError::InvalidInput(
            "cannot move or rename workspace root directory".into(),
        ));
    }

    if let Some(parent) = to_abs.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| LcError::Io(format!("failed creating parent directory: {e}")))?;
    }

    if from_norm != to_norm && to_abs.is_file() {
        if let Ok(meta) = fs::metadata(&to_abs) {
            if meta.len() <= MAX_DELETE_BACKUP_BYTES {
                if let Ok(content) = fs::read_to_string(&to_abs) {
                    push_backup(
                        backups,
                        WorkspaceBackup {
                            rel_path: to_norm.clone(),
                            previous_content: Some(content),
                            timestamp_ms: now_ms,
                        },
                    );
                }
            }
        }
    }

    fs::rename(&from_abs, &to_abs).map_err(|e| {
        LcError::Io(format!(
            "failed renaming '{from_norm}' to '{to_norm}': {e}"
        ))
    })?;

    Ok(to_norm)
}

/// Creates a directory (and any missing parents) strictly inside `root`.
///
/// Rejects empty or workspace-root paths and returns the normalized relative path.
pub fn create_dir_jailed(root: &Path, rel_path: &str) -> Result<String, LcError> {
    if rel_path.trim().is_empty() {
        return Err(LcError::InvalidInput("missing directory path".into()));
    }
    let (abs_path, norm_rel) = resolve_jailed_path(root, rel_path, true)?;
    if norm_rel.is_empty() {
        return Err(LcError::InvalidInput(
            "cannot create workspace root directory".into(),
        ));
    }
    fs::create_dir_all(&abs_path)
        .map_err(|e| LcError::Io(format!("failed creating directory '{norm_rel}': {e}")))?;
    Ok(norm_rel)
}

/// Reads a 1-indexed inclusive line range from a UTF-8 file strictly inside `root`.
///
/// If `start_line == 0`, it is treated as `1`. If `end_line == 0`, up to 400 lines
/// starting at `start_line` are returned. Returned content prefixes each line with
/// `<line_no>: `. Returns `(FileReadResult, actual_start, actual_end, total_lines)`.
pub fn read_file_lines(
    root: &Path,
    rel_path: &str,
    start_line: usize,
    end_line: usize,
) -> Result<(FileReadResult, usize, usize, usize), LcError> {
    if rel_path.trim().is_empty() {
        return Err(LcError::InvalidInput("missing file path".into()));
    }
    let (abs_path, norm_rel) = resolve_jailed_path(root, rel_path, false)?;
    if norm_rel.is_empty() || !abs_path.is_file() {
        return Err(LcError::InvalidInput(format!("not a file: {norm_rel}")));
    }
    let text = fs::read_to_string(&abs_path)
        .map_err(|e| LcError::Io(format!("failed reading '{norm_rel}': {e}")))?;
    let size_bytes = text.len() as u64;
    let language = detect_language(&norm_rel);

    let lines: Vec<&str> = text.lines().collect();
    let total_lines = lines.len();
    if total_lines == 0 {
        return Ok((
            FileReadResult {
                path: norm_rel,
                content: String::new(),
                size_bytes,
                language,
                truncated: false,
            },
            0,
            0,
            0,
        ));
    }

    let actual_start = if start_line == 0 {
        1
    } else {
        start_line.min(total_lines)
    };
    let actual_end = if end_line == 0 {
        actual_start.saturating_add(400).min(total_lines)
    } else {
        end_line.max(actual_start).min(total_lines)
    };

    let mut out = String::new();
    for line_no in actual_start..=actual_end {
        if !out.is_empty() {
            out.push('\n');
        }
        out.push_str(&format!("{line_no}: {}", lines[line_no - 1]));
    }

    let (slice, byte_truncated) = truncate_utf8(&out, MAX_FILE_BYTES);
    let truncated = byte_truncated || actual_start > 1 || actual_end < total_lines;

    Ok((
        FileReadResult {
            path: norm_rel,
            content: slice.to_string(),
            size_bytes,
            language,
            truncated,
        },
        actual_start,
        actual_end,
        total_lines,
    ))
}

/// Returns the default path used to persist the active workspace root (`data/workspace.json`).
pub fn default_workspace_state_path() -> PathBuf {
    PathBuf::from("data/workspace.json")
}

/// Atomically persists the active workspace root to `data/workspace.json` via a `.tmp` file rename.
pub fn save_persisted_workspace(root: &Path) -> Result<(), LcError> {
    let state_path = default_workspace_state_path();
    if let Some(parent) = state_path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)
                .map_err(|e| LcError::Io(format!("failed creating workspace state dir: {e}")))?;
        }
    }
    let tmp_path = state_path.with_extension("json.tmp");
    let root_str = display_path(root);
    let payload = format!("{{\"root\":\"{}\"}}", escape_json(&root_str));
    fs::write(&tmp_path, payload.as_bytes())
        .map_err(|e| LcError::Io(format!("failed writing temp workspace state: {e}")))?;
    fs::rename(&tmp_path, &state_path)
        .map_err(|e| LcError::Io(format!("failed persisting workspace state: {e}")))?;
    Ok(())
}

/// Loads the persisted workspace root from `data/workspace.json` if it exists and is a directory.
pub fn load_persisted_workspace() -> Option<PathBuf> {
    let content = fs::read_to_string(default_workspace_state_path()).ok()?;
    let raw_root = extract_json_string(&content, "root")?;
    let path = PathBuf::from(raw_root.trim());
    if path.exists() && path.is_dir() {
        Some(path)
    } else {
        None
    }
}

/// Removes `data/workspace.json`, ignoring `NotFound`.
pub fn clear_persisted_workspace() {
    if let Err(e) = fs::remove_file(default_workspace_state_path()) {
        if e.kind() != std::io::ErrorKind::NotFound {
            let _ = e;
        }
    }
}

/// Result returned by [`run_workspace_command`].
#[derive(Debug, Clone)]
pub struct CommandResult {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
}

/// Executes a shell command with `current_dir(root)` and a bounded timeout.
///
/// Rejects empty commands. `timeout_secs == 0` defaults to `30`; non-zero values are
/// clamped to `1..=120`. Stdout and stderr are truncated to 16 KB each.
pub fn run_workspace_command(
    root: &Path,
    command: &str,
    timeout_secs: u64,
) -> Result<CommandResult, LcError> {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return Err(LcError::InvalidInput("command must not be empty".into()));
    }
    let effective_secs = if timeout_secs == 0 {
        30
    } else {
        timeout_secs.clamp(1, 120)
    };
    let timeout = Duration::from_secs(effective_secs);

    #[cfg(windows)]
    let mut cmd = {
        let mut c = Command::new("cmd");
        c.args(["/C", trimmed]);
        c
    };
    #[cfg(not(windows))]
    let mut cmd = {
        let mut c = Command::new("sh");
        c.args(["-c", trimmed]);
        c
    };

    let mut child = cmd
        .current_dir(root)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| LcError::Io(format!("failed spawning command: {e}")))?;

    let start = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) => {
                if start.elapsed() >= timeout {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Ok(CommandResult {
                        exit_code: -1,
                        stdout: String::new(),
                        stderr: format!("command timed out after {effective_secs}s"),
                        timed_out: true,
                    });
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(LcError::Io(format!("failed waiting on command: {e}")));
            }
        }
    };

    let output = child
        .wait_with_output()
        .map_err(|e| LcError::Io(format!("failed reading command output: {e}")))?;
    let raw_stdout = String::from_utf8_lossy(&output.stdout);
    let raw_stderr = String::from_utf8_lossy(&output.stderr);
    let (stdout_slice, _) = truncate_utf8(&raw_stdout, MAX_COMMAND_OUTPUT_BYTES);
    let (stderr_slice, _) = truncate_utf8(&raw_stderr, MAX_COMMAND_OUTPUT_BYTES);

    Ok(CommandResult {
        exit_code: status.code().unwrap_or(-1),
        stdout: stdout_slice.to_string(),
        stderr: stderr_slice.to_string(),
        timed_out: false,
    })
}

// ---------------------------------------------------------------------------
// HTTP handlers for `/api/workspace*`
// ---------------------------------------------------------------------------

pub(crate) fn handle_get_workspace(state: &AppState, req: &HttpRequest, now_s: u64) -> HttpResponse {
    if let Err(resp) = require_auth(state, req, now_s) {
        return resp;
    }
    let count = state.workspace_backups.len();
    match &state.workspace_root {
        Some(root) => {
            let root_str = display_path(root);
            let name = folder_name(root);
            HttpResponse::json(
                200,
                format!(
                    "{{\"root\":\"{}\",\"name\":\"{}\",\"can_undo_count\":{count}}}",
                    escape_json(&root_str),
                    escape_json(&name)
                ),
            )
        }
        None => HttpResponse::json(
            200,
            format!("{{\"root\":null,\"name\":null,\"can_undo_count\":{count}}}"),
        ),
    }
}

pub(crate) fn handle_set_workspace(
    state: &mut AppState,
    req: &HttpRequest,
    now_s: u64,
    now_ms: u64,
) -> HttpResponse {
    let claims = match require_auth(state, req, now_s) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if !matches!(claims.role, Role::Admin | Role::Engineer) {
        return HttpResponse::error_json(403, "admin or engineer role required to set workspace");
    }
    let raw_path = match extract_json_string(&req.body, "path") {
        Some(p) if !p.trim().is_empty() => p.trim().to_string(),
        _ => return HttpResponse::error_json(400, "missing or empty 'path'"),
    };
    let canonical = match fs::canonicalize(&raw_path) {
        Ok(p) if p.is_dir() => p,
        Ok(_) => return HttpResponse::error_json(400, "path is not a directory"),
        Err(e) => return HttpResponse::error_json(400, &format!("invalid workspace path: {e}")),
    };
    let root_str = display_path(&canonical);
    let name = folder_name(&canonical);
    let _ = save_persisted_workspace(&canonical);
    state.workspace_root = Some(canonical);
    state.workspace_backups.clear();

    let ctx = TraceContext::new("workspace", "set");
    state.append_audit(
        &ctx,
        now_ms,
        "workspace_selected",
        format!(
            "{{\"actor\":\"{}\",\"role\":\"{}\",\"root\":\"{}\"}}",
            escape_json(&claims.sub),
            role_to_str(claims.role),
            escape_json(&root_str)
        ),
    );

    HttpResponse::json(
        200,
        format!(
            "{{\"root\":\"{}\",\"name\":\"{}\",\"can_undo_count\":0}}",
            escape_json(&root_str),
            escape_json(&name)
        ),
    )
}

/// Runs a spawned native picker process with a timeout, killing it on timeout
/// so orphaned dialog processes cannot accumulate.
fn wait_child_with_timeout(
    mut child: std::process::Child,
    timeout: Duration,
) -> Result<std::process::Output, LcError> {
    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(_)) => {
                return child
                    .wait_with_output()
                    .map_err(|e| LcError::Io(format!("failed reading folder picker output: {e}")));
            }
            Ok(None) => {
                if start.elapsed() >= timeout {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(LcError::Io("folder picker timed out".into()));
                }
                std::thread::sleep(Duration::from_millis(80));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(LcError::Io(format!("failed waiting on folder picker: {e}")));
            }
        }
    }
}

/// Opens the OS-native "Open Folder" dialog and returns the selected path,
/// or `Ok(None)` if the user cancelled.
pub fn pick_folder_native() -> Result<Option<String>, LcError> {
    pick_folder_native_with_prompt("Select Workspace Folder")
}

/// Opens the OS-native "Open Folder" dialog with a custom prompt string and
/// returns the selected path, or `Ok(None)` if the user cancelled.
pub fn pick_folder_native_with_prompt(prompt: &str) -> Result<Option<String>, LcError> {
    let picker_timeout = Duration::from_secs(60);

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let ps_prompt = prompt.replace('\'', "''");

        let script = format!(
            "Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; $owner = New-Object System.Windows.Forms.Form; $owner.StartPosition = 'Manual'; $owner.Location = New-Object System.Drawing.Point(-32000, -32000); $owner.Size = New-Object System.Drawing.Size(1, 1); $owner.ShowInTaskbar = $false; $owner.TopMost = $true; $owner.Show(); $owner.Activate(); $d = New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description = '{ps_prompt}'; $d.ShowNewFolderButton = $true; $d.AutoUpgradeEnabled = $true; try {{ if ($d.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {{ Write-Output $d.SelectedPath }} }} finally {{ $owner.Close(); $owner.Dispose() }}"
        );
        let child = Command::new("powershell")
            .args(["-NoProfile", "-STA", "-Command", &script])
            .creation_flags(CREATE_NO_WINDOW)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| LcError::Io(format!("failed to launch folder picker: {e}")))?;
        let output = wait_child_with_timeout(child, picker_timeout)?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            return Err(LcError::Io(if stderr.is_empty() {
                "folder picker exited with an error".into()
            } else {
                format!("folder picker failed: {stderr}")
            }));
        }
        let path = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if path.is_empty() {
            Ok(None)
        } else {
            Ok(Some(path))
        }
    }

    #[cfg(target_os = "macos")]
    {
        let escaped_prompt = prompt.replace('\\', "\\\\").replace('"', "\\\"");
        let osa_expr = format!("POSIX path of (choose folder with prompt \"{escaped_prompt}\")");
        let output = Command::new("osascript")
            .args([
                "-e",
                "try",
                "-e",
                &osa_expr,
                "-e",
                "on error",
                "-e",
                "return \"\"",
                "-e",
                "end try",
            ])
            .output()
            .map_err(|e| LcError::Io(format!("failed to launch folder picker: {e}")))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            return Err(LcError::Io(if stderr.is_empty() {
                "folder picker exited with an error".into()
            } else {
                format!("folder picker failed: {stderr}")
            }));
        }
        let path = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if path.is_empty() {
            Ok(None)
        } else {
            Ok(Some(path))
        }
    }

    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        let zenity_title = format!("--title={prompt}");
        let candidates: Vec<(&str, Vec<&str>)> = vec![
            (
                "zenity",
                vec!["--file-selection", "--directory", zenity_title.as_str()],
            ),
            ("kdialog", vec!["--getexistingdirectory", "."]),
        ];
        for (cmd, args) in candidates {
            match Command::new(cmd).args(&args).output() {
                Ok(output) => {
                    let path = String::from_utf8_lossy(&output.stdout).trim().to_string();
                    if !output.status.success() || path.is_empty() {
                        return Ok(None);
                    }
                    return Ok(Some(path));
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(e) => {
                    return Err(LcError::Io(format!(
                        "failed to launch folder picker '{cmd}': {e}"
                    )));
                }
            }
        }
        Err(LcError::Io(
            "no native folder picker found; enter path manually".into(),
        ))
    }
}

fn apply_picked_folder(
    state: &mut AppState,
    claims: &JwtClaims,
    picked: Result<Option<String>, LcError>,
    now_ms: u64,
) -> HttpResponse {
    match picked {
        Err(e) => HttpResponse::error_json(500, &e.to_string()),
        Ok(None) => {
            let count = state.workspace_backups.len();
            match &state.workspace_root {
                Some(root) => {
                    let root_str = display_path(root);
                    let name = folder_name(root);
                    HttpResponse::json(
                        200,
                        format!(
                            "{{\"cancelled\":true,\"root\":\"{}\",\"name\":\"{}\",\"can_undo_count\":{count}}}",
                            escape_json(&root_str),
                            escape_json(&name)
                        ),
                    )
                }
                None => HttpResponse::json(
                    200,
                    format!(
                        "{{\"cancelled\":true,\"root\":null,\"name\":null,\"can_undo_count\":{count}}}"
                    ),
                ),
            }
        }
        Ok(Some(raw_path)) => {
            let trimmed = raw_path.trim();
            if trimmed.is_empty() {
                return apply_picked_folder(state, claims, Ok(None), now_ms);
            }
            let canonical = match fs::canonicalize(trimmed) {
                Ok(p) if p.is_dir() => p,
                Ok(_) => return HttpResponse::error_json(400, "path is not a directory"),
                Err(e) => {
                    return HttpResponse::error_json(400, &format!("invalid workspace path: {e}"))
                }
            };
            let root_str = display_path(&canonical);
            let name = folder_name(&canonical);
            let _ = save_persisted_workspace(&canonical);
            state.workspace_root = Some(canonical);
            state.workspace_backups.clear();

            let ctx = TraceContext::new("workspace", "open");
            state.append_audit(
                &ctx,
                now_ms,
                "workspace_opened",
                format!(
                    "{{\"actor\":\"{}\",\"role\":\"{}\",\"root\":\"{}\"}}",
                    escape_json(&claims.sub),
                    role_to_str(claims.role),
                    escape_json(&root_str)
                ),
            );

            HttpResponse::json(
                200,
                format!(
                    "{{\"cancelled\":false,\"root\":\"{}\",\"name\":\"{}\",\"can_undo_count\":0}}",
                    escape_json(&root_str),
                    escape_json(&name)
                ),
            )
        }
    }
}

/// Handles `POST /api/workspace/pick` with an already-locked [`AppState`].
pub fn handle_pick_workspace(
    state: &mut AppState,
    req: &HttpRequest,
    now_s: u64,
    now_ms: u64,
) -> HttpResponse {
    let claims = match require_auth(state, req, now_s) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if !matches!(claims.role, Role::Admin | Role::Engineer) {
        return HttpResponse::error_json(403, "admin or engineer role required to pick workspace");
    }
    let picked = pick_folder_native();
    apply_picked_folder(state, &claims, picked, now_ms)
}

/// Handles `POST /api/workspace/pick` without holding the `AppState` mutex
/// while the blocking native OS folder dialog is open.
pub fn handle_pick_workspace_unlocked(
    state: &Arc<Mutex<AppState>>,
    req: &HttpRequest,
    now_s: u64,
    now_ms: u64,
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
    if !matches!(claims.role, Role::Admin | Role::Engineer) {
        return HttpResponse::error_json(403, "admin or engineer role required to pick workspace");
    }

    // Drop the lock while the blocking OS dialog is displayed so `/api/health` stays responsive.
    let picked = pick_folder_native();

    let mut guard = match state.lock() {
        Ok(g) => g,
        Err(_) => return HttpResponse::error_json(500, "internal state lock error"),
    };
    apply_picked_folder(&mut guard, &claims, picked, now_ms)
}

pub(crate) fn handle_clear_workspace(
    state: &mut AppState,
    req: &HttpRequest,
    now_s: u64,
) -> HttpResponse {
    let claims = match require_auth(state, req, now_s) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if !matches!(claims.role, Role::Admin | Role::Engineer) {
        return HttpResponse::error_json(403, "admin or engineer role required to clear workspace");
    }
    clear_persisted_workspace();
    state.workspace_root = None;
    state.workspace_backups.clear();
    HttpResponse::json(200, "{\"cleared\":true}")
}

/// Lists local directories for the in-app folder browser (`GET /api/workspace/browse?path=...`).
pub(crate) fn handle_browse_folders(
    state: &AppState,
    req: &HttpRequest,
    now_s: u64,
) -> HttpResponse {
    let claims = match require_auth(state, req, now_s) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if !matches!(claims.role, Role::Admin | Role::Engineer) {
        return HttpResponse::error_json(403, "admin or engineer role required to browse folders");
    }

    let raw_path = query_param(&req.query, "path")
        .unwrap_or_default()
        .trim()
        .to_string();

    if raw_path.is_empty() {
        let mut roots: Vec<(String, String)> = Vec::new();
        if let Ok(cwd) = std::env::current_dir() {
            let p = display_path(&cwd);
            let label = format!("Current ({})", folder_name(&cwd));
            roots.push((label, p));
        }
        if let Some(home) = std::env::var_os("USERPROFILE")
            .or_else(|| std::env::var_os("HOME"))
            .map(PathBuf::from)
        {
            if home.is_dir() {
                let p = display_path(&home);
                if !roots.iter().any(|(_, existing)| existing == &p) {
                    roots.push((format!("Home ({})", folder_name(&home)), p));
                }
            }
        }
        #[cfg(windows)]
        {
            for letter in b'A'..=b'Z' {
                let drive = format!("{}:\\", letter as char);
                let path = Path::new(&drive);
                if path.exists() && !roots.iter().any(|(_, existing)| existing == &drive) {
                    roots.push((drive.clone(), drive));
                }
            }
        }
        #[cfg(not(windows))]
        {
            if !roots.iter().any(|(_, existing)| existing == "/") {
                roots.push(("/".to_string(), "/".to_string()));
            }
        }

        let items: Vec<String> = roots
            .into_iter()
            .map(|(name, path)| {
                format!(
                    "{{\"name\":\"{}\",\"path\":\"{}\"}}",
                    escape_json(&name),
                    escape_json(&path)
                )
            })
            .collect();
        return HttpResponse::json(
            200,
            format!("{{\"current\":null,\"parent\":null,\"dirs\":[{}]}}", items.join(",")),
        );
    }

    let canonical = match fs::canonicalize(&raw_path) {
        Ok(p) if p.is_dir() => p,
        Ok(_) => return HttpResponse::error_json(400, "path is not a directory"),
        Err(e) => return HttpResponse::error_json(400, &format!("invalid folder path: {e}")),
    };

    let current_str = display_path(&canonical);
    let parent_json = match canonical.parent() {
        Some(p) if !display_path(p).is_empty() && display_path(p) != current_str => {
            format!("\"{}\"", escape_json(&display_path(p)))
        }
        _ => "null".to_string(),
    };

    let mut dirs: Vec<(String, String)> = Vec::new();
    if let Ok(read_dir) = fs::read_dir(&canonical) {
        for entry in read_dir.flatten() {
            if let Ok(ft) = entry.file_type() {
                if ft.is_dir() {
                    let name = entry.file_name().to_string_lossy().to_string();
                    let full = display_path(&entry.path());
                    dirs.push((name, full));
                }
            }
        }
    }
    dirs.sort_by(|a, b| a.0.to_ascii_lowercase().cmp(&b.0.to_ascii_lowercase()));
    dirs.truncate(200);

    let items: Vec<String> = dirs
        .into_iter()
        .map(|(name, path)| {
            format!(
                "{{\"name\":\"{}\",\"path\":\"{}\"}}",
                escape_json(&name),
                escape_json(&path)
            )
        })
        .collect();

    HttpResponse::json(
        200,
        format!(
            "{{\"current\":\"{}\",\"parent\":{parent_json},\"dirs\":[{}]}}",
            escape_json(&current_str),
            items.join(",")
        ),
    )
}

pub(crate) fn handle_workspace_tree(
    state: &AppState,
    req: &HttpRequest,
    now_s: u64,
) -> HttpResponse {
    if let Err(resp) = require_auth(state, req, now_s) {
        return resp;
    }
    let Some(root) = state.workspace_root.as_deref() else {
        return HttpResponse::error_json(400, "no workspace folder selected");
    };
    let rel_dir = query_param(&req.query, "dir").unwrap_or_default();
    let depth = query_param(&req.query, "depth")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(DEFAULT_TREE_DEPTH);
    let max_entries = query_param(&req.query, "max_entries")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(DEFAULT_TREE_MAX_ENTRIES);

    match list_tree(root, &rel_dir, depth, max_entries) {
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
            HttpResponse::json(
                200,
                format!(
                    "{{\"root\":\"{}\",\"entries\":[{}]}}",
                    escape_json(&display_path(root)),
                    items.join(",")
                ),
            )
        }
        Err(e) => {
            let status = if matches!(e, LcError::PolicyDenied(_)) {
                403
            } else {
                400
            };
            HttpResponse::error_json(status, &e.to_string())
        }
    }
}

pub(crate) fn handle_workspace_read_file(
    state: &AppState,
    req: &HttpRequest,
    now_s: u64,
) -> HttpResponse {
    if let Err(resp) = require_auth(state, req, now_s) {
        return resp;
    }
    let Some(root) = state.workspace_root.as_deref() else {
        return HttpResponse::error_json(400, "no workspace folder selected");
    };
    let rel_path = match query_param(&req.query, "path") {
        Some(p) if !p.trim().is_empty() => p,
        _ => return HttpResponse::error_json(400, "missing 'path' query parameter"),
    };
    match read_file_text(root, &rel_path) {
        Ok(res) => {
            let has_backup = has_backup_for(&state.workspace_backups, &res.path);
            HttpResponse::json(
                200,
                format!(
                    "{{\"path\":\"{}\",\"content\":\"{}\",\"size_bytes\":{},\"language\":\"{}\",\"truncated\":{},\"has_backup\":{has_backup}}}",
                    escape_json(&res.path),
                    escape_json(&res.content),
                    res.size_bytes,
                    res.language,
                    res.truncated
                ),
            )
        }
        Err(e) => {
            let status = if matches!(e, LcError::PolicyDenied(_)) {
                403
            } else {
                400
            };
            HttpResponse::error_json(status, &e.to_string())
        }
    }
}

pub(crate) fn handle_workspace_write_file(
    state: &mut AppState,
    req: &HttpRequest,
    now_s: u64,
    now_ms: u64,
) -> HttpResponse {
    let claims = match require_auth(state, req, now_s) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if !matches!(claims.role, Role::Admin | Role::Engineer) {
        return HttpResponse::error_json(403, "admin or engineer role required to write files");
    }
    let Some(root) = state.workspace_root.clone() else {
        return HttpResponse::error_json(400, "no workspace folder selected");
    };
    let rel_path = match extract_json_string(&req.body, "path") {
        Some(p) if !p.trim().is_empty() => p,
        _ => return HttpResponse::error_json(400, "missing or empty 'path'"),
    };
    let content = match extract_json_string(&req.body, "content") {
        Some(c) => c,
        None => return HttpResponse::error_json(400, "missing 'content'"),
    };

    match write_file_with_backup(&root, &mut state.workspace_backups, &rel_path, &content, now_ms) {
        Ok(res) => {
            let ctx = TraceContext::new("workspace", "write");
            state.append_audit(
                &ctx,
                now_ms,
                "workspace_file_written",
                format!(
                    "{{\"actor\":\"{}\",\"role\":\"{}\",\"path\":\"{}\",\"size_bytes\":{}}}",
                    escape_json(&claims.sub),
                    role_to_str(claims.role),
                    escape_json(&res.path),
                    res.size_bytes
                ),
            );
            HttpResponse::json(
                200,
                format!(
                    "{{\"path\":\"{}\",\"size_bytes\":{},\"backed_up\":{},\"has_backup\":true}}",
                    escape_json(&res.path),
                    res.size_bytes,
                    res.backed_up
                ),
            )
        }
        Err(e) => {
            let status = if matches!(e, LcError::PolicyDenied(_)) {
                403
            } else {
                400
            };
            HttpResponse::error_json(status, &e.to_string())
        }
    }
}

pub(crate) fn handle_workspace_search(
    state: &AppState,
    req: &HttpRequest,
    now_s: u64,
) -> HttpResponse {
    if let Err(resp) = require_auth(state, req, now_s) {
        return resp;
    }
    let Some(root) = state.workspace_root.as_deref() else {
        return HttpResponse::error_json(400, "no workspace folder selected");
    };
    let query = match extract_json_string(&req.body, "query") {
        Some(q) if !q.trim().is_empty() => q,
        _ => return HttpResponse::error_json(400, "missing or empty 'query'"),
    };
    let rel_dir = extract_json_string(&req.body, "path").unwrap_or_default();
    let max_results = extract_json_u64(&req.body, "max_results")
        .map(|n| n as usize)
        .unwrap_or(DEFAULT_SEARCH_MAX_RESULTS);

    match search_text(root, &query, &rel_dir, max_results) {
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
            HttpResponse::json(200, format!("{{\"matches\":[{}]}}", items.join(",")))
        }
        Err(e) => {
            let status = if matches!(e, LcError::PolicyDenied(_)) {
                403
            } else {
                400
            };
            HttpResponse::error_json(status, &e.to_string())
        }
    }
}

pub(crate) fn handle_workspace_undo(
    state: &mut AppState,
    req: &HttpRequest,
    now_s: u64,
    now_ms: u64,
) -> HttpResponse {
    let claims = match require_auth(state, req, now_s) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if !matches!(claims.role, Role::Admin | Role::Engineer) {
        return HttpResponse::error_json(403, "admin or engineer role required to undo edits");
    }
    let Some(root) = state.workspace_root.clone() else {
        return HttpResponse::error_json(400, "no workspace folder selected");
    };
    let target = extract_json_string(&req.body, "path");
    match undo_last_backup(&root, &mut state.workspace_backups, target.as_deref()) {
        Ok(res) => {
            if res.restored {
                let ctx = TraceContext::new("workspace", "undo");
                state.append_audit(
                    &ctx,
                    now_ms,
                    "workspace_undo",
                    format!(
                        "{{\"actor\":\"{}\",\"role\":\"{}\",\"path\":\"{}\",\"action\":\"{}\"}}",
                        escape_json(&claims.sub),
                        role_to_str(claims.role),
                        escape_json(res.path.as_deref().unwrap_or("")),
                        res.action
                    ),
                );
            }
            let path_json = match res.path {
                Some(ref p) => format!("\"{}\"", escape_json(p)),
                None => "null".to_string(),
            };
            HttpResponse::json(
                200,
                format!(
                    "{{\"restored\":{},\"path\":{path_json},\"remaining_backups\":{}}}",
                    res.restored, res.remaining_backups
                ),
            )
        }
        Err(e) => {
            let status = if matches!(e, LcError::PolicyDenied(_)) {
                403
            } else {
                400
            };
            HttpResponse::error_json(status, &e.to_string())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEST_COUNTER: AtomicU64 = AtomicU64::new(0);

    fn make_temp_workspace(prefix: &str) -> PathBuf {
        let id = TEST_COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "lc_ws_test_{prefix}_{}_{id}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create temp workspace");
        dir
    }

    #[test]
    fn test_path_traversal_and_absolute_paths_rejected() {
        let root = make_temp_workspace("traversal");
        assert!(matches!(
            resolve_jailed_path(&root, "../secret.txt", false),
            Err(LcError::PolicyDenied(_))
        ));
        assert!(matches!(
            resolve_jailed_path(&root, "src/../../outside.txt", true),
            Err(LcError::PolicyDenied(_))
        ));
        assert!(matches!(
            resolve_jailed_path(&root, "/etc/passwd", false),
            Err(LcError::PolicyDenied(_))
        ));
        assert!(matches!(
            resolve_jailed_path(&root, "C:\\Windows\\System32\\drivers\\etc\\hosts", false),
            Err(LcError::PolicyDenied(_))
        ));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn test_sensitive_paths_rejected_and_env_example_allowed() {
        let root = make_temp_workspace("sensitive");
        let denied = [
            ".env",
            ".env.local",
            "config/.env.prod",
            "id_rsa",
            "certs/server.pem",
            "keys/private.key",
            ".git/config",
            "credentials.json",
        ];
        for p in denied {
            assert!(
                matches!(resolve_jailed_path(&root, p, true), Err(LcError::PolicyDenied(_))),
                "expected deny for {p}"
            );
        }

        // .env.example is explicitly allowed.
        let mut backups = Vec::new();
        let res = write_file_with_backup(&root, &mut backups, ".env.example", "FOO=bar\n", 100)
            .expect("env.example allowed");
        assert_eq!(res.path, ".env.example");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn test_create_read_edit_overwrite_backup_undo_roundtrip() {
        let root = make_temp_workspace("roundtrip");
        let mut backups = Vec::new();

        // 1. Create new file (previous_content = None).
        let w1 = write_file_with_backup(&root, &mut backups, "src/hello.rs", "fn main() {}\n", 1)
            .expect("create file");
        assert_eq!(w1.path, "src/hello.rs");
        assert_eq!(backups.len(), 1);
        assert_eq!(backups[0].previous_content, None);

        // 2. Read file.
        let r1 = read_file_text(&root, "src/hello.rs").expect("read file");
        assert_eq!(r1.content, "fn main() {}\n");
        assert_eq!(r1.language, "rust");
        assert!(!r1.truncated);

        // 3. Edit file.
        let e1 = edit_file_with_backup(
            &root,
            &mut backups,
            "src/hello.rs",
            "fn main() {}",
            "fn main() { println!(\"hi\"); }",
            2,
        )
        .expect("edit file");
        assert_eq!(e1.path, "src/hello.rs");
        assert_eq!(backups.len(), 2);

        // Target not found -> error, no extra backup pushed.
        assert!(edit_file_with_backup(
            &root,
            &mut backups,
            "src/hello.rs",
            "NON_EXISTENT",
            "x",
            3
        )
        .is_err());
        assert_eq!(backups.len(), 2);

        // 4. Overwrite file.
        write_file_with_backup(&root, &mut backups, "src/hello.rs", "v3\n", 4)
            .expect("overwrite file");
        assert_eq!(backups.len(), 3);

        // 5. Undo overwrite -> back to edit result.
        let u1 = undo_last_backup(&root, &mut backups, None).expect("undo overwrite");
        assert!(u1.restored);
        assert_eq!(u1.action, "restored");
        assert_eq!(
            read_file_text(&root, "src/hello.rs").unwrap().content,
            "fn main() { println!(\"hi\"); }\n"
        );

        // 6. Undo edit -> back to initial create.
        let u2 = undo_last_backup(&root, &mut backups, Some("src/hello.rs")).expect("undo edit");
        assert!(u2.restored);
        assert_eq!(
            read_file_text(&root, "src/hello.rs").unwrap().content,
            "fn main() {}\n"
        );

        // 7. Undo create -> file removed.
        let u3 = undo_last_backup(&root, &mut backups, None).expect("undo create");
        assert!(u3.restored);
        assert_eq!(u3.action, "deleted_new_file");
        assert!(!root.join("src/hello.rs").exists());
        assert_eq!(u3.remaining_backups, 0);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn test_tree_skips_noisy_dirs_and_search_is_case_insensitive() {
        let root = make_temp_workspace("tree_search");
        fs::create_dir_all(root.join(".git")).unwrap();
        fs::write(root.join(".git/HEAD"), "ref: refs/heads/main").unwrap();
        fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
        fs::write(root.join("node_modules/pkg/index.js"), "needle here").unwrap();
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("src/app.py"), "def greet():\n    return 'Hello NEEDLE'\n").unwrap();
        fs::write(root.join("README.md"), "# Demo\n").unwrap();

        let entries = list_tree(&root, "", 2, 100).expect("list tree");
        let paths: Vec<&str> = entries.iter().map(|e| e.path.as_str()).collect();
        assert!(paths.contains(&"src"));
        assert!(paths.contains(&"src/app.py"));
        assert!(paths.contains(&"README.md"));
        assert!(!paths.iter().any(|p| p.starts_with(".git")));
        assert!(!paths.iter().any(|p| p.starts_with("node_modules")));
        // Dirs come before files at root level.
        assert_eq!(entries[0].kind, "dir");

        let hits = search_text(&root, "needle", "", 50).expect("search");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].path, "src/app.py");
        assert_eq!(hits[0].line, 2);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn test_backup_stack_capped_at_50() {
        let root = make_temp_workspace("cap");
        let mut backups = Vec::new();
        for i in 0..60 {
            write_file_with_backup(&root, &mut backups, "log.txt", &format!("line {i}"), i as u64)
                .expect("write");
        }
        assert_eq!(backups.len(), MAX_BACKUPS);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn test_delete_path_with_backup_and_empty_dir() {
        let root = make_temp_workspace("delete");
        let mut backups = Vec::new();

        // Reject empty/root paths.
        assert!(delete_path_with_backup(&root, &mut backups, "", 1).is_err());
        assert!(delete_path_with_backup(&root, &mut backups, ".", 1).is_err());

        write_file_with_backup(&root, &mut backups, "notes.txt", "keep me", 1).unwrap();
        let deleted = delete_path_with_backup(&root, &mut backups, "notes.txt", 2)
            .expect("delete file");
        assert_eq!(deleted, "notes.txt");
        assert!(!root.join("notes.txt").exists());

        // Last backup holds the deleted content so undo restores it.
        let undone = undo_last_backup(&root, &mut backups, Some("notes.txt")).expect("undo delete");
        assert!(undone.restored);
        assert_eq!(fs::read_to_string(root.join("notes.txt")).unwrap(), "keep me");

        // Empty directory removal succeeds; non-empty fails.
        fs::create_dir_all(root.join("empty_dir")).unwrap();
        let rm_dir = delete_path_with_backup(&root, &mut backups, "empty_dir", 3)
            .expect("delete empty dir");
        assert_eq!(rm_dir, "empty_dir");
        assert!(!root.join("empty_dir").exists());

        fs::create_dir_all(root.join("nonempty")).unwrap();
        fs::write(root.join("nonempty/a.txt"), "x").unwrap();
        assert!(delete_path_with_backup(&root, &mut backups, "nonempty", 4).is_err());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn test_rename_path_jailed_and_overwrite_backup() {
        let root = make_temp_workspace("rename");
        let mut backups = Vec::new();

        fs::write(root.join("src.txt"), "new content").unwrap();
        fs::write(root.join("dst.txt"), "old dst").unwrap();

        // Reject root rename and traversal.
        assert!(rename_path_jailed(&root, &mut backups, "", "a.txt", 1).is_err());
        assert!(rename_path_jailed(&root, &mut backups, "src.txt", "../escape.txt", 1).is_err());

        // Overwriting existing destination backs up dst.txt.
        let norm = rename_path_jailed(&root, &mut backups, "src.txt", "nested/dst2.txt", 2)
            .expect("rename to nested");
        assert_eq!(norm, "nested/dst2.txt");
        assert!(!root.join("src.txt").exists());
        assert_eq!(fs::read_to_string(root.join("nested/dst2.txt")).unwrap(), "new content");

        // Rename over existing dst.txt pushes backup for dst.txt.
        let norm2 = rename_path_jailed(&root, &mut backups, "nested/dst2.txt", "dst.txt", 3)
            .expect("rename overwrite");
        assert_eq!(norm2, "dst.txt");
        assert_eq!(fs::read_to_string(root.join("dst.txt")).unwrap(), "new content");
        assert!(backups.iter().any(|b| b.rel_path == "dst.txt" && b.previous_content.as_deref() == Some("old dst")));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn test_create_dir_jailed() {
        let root = make_temp_workspace("mkdir");
        assert!(create_dir_jailed(&root, "").is_err());
        assert!(create_dir_jailed(&root, "../outside").is_err());

        let created = create_dir_jailed(&root, "a/b/c").expect("create nested dirs");
        assert_eq!(created, "a/b/c");
        assert!(root.join("a/b/c").is_dir());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn test_read_file_lines_clamping_and_numbering() {
        let root = make_temp_workspace("lines");
        let content = (1..=10)
            .map(|i| format!("line {i}"))
            .collect::<Vec<_>>()
            .join("\n");
        fs::write(root.join("ten.txt"), &content).unwrap();

        let (res, start, end, total) = read_file_lines(&root, "ten.txt", 3, 5).expect("slice");
        assert_eq!(start, 3);
        assert_eq!(end, 5);
        assert_eq!(total, 10);
        assert_eq!(res.content, "3: line 3\n4: line 4\n5: line 5");
        assert!(res.truncated);

        // start_line=0 -> 1, end_line=0 -> up to start+400 (clamped to total).
        let (all, s2, e2, t2) = read_file_lines(&root, "ten.txt", 0, 0).expect("all lines");
        assert_eq!(s2, 1);
        assert_eq!(e2, 10);
        assert_eq!(t2, 10);
        assert!(!all.truncated);
        assert!(all.content.starts_with("1: line 1\n"));
        assert!(all.content.ends_with("10: line 10"));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn test_run_workspace_command_stdout_nonzero_and_timeout() {
        let root = make_temp_workspace("cmd");

        // Reject empty command.
        assert!(run_workspace_command(&root, "   ", 5).is_err());

        // Stdout capture.
        let ok = run_workspace_command(&root, "echo hello_lc", 5).expect("echo cmd");
        assert_eq!(ok.exit_code, 0);
        assert!(!ok.timed_out);
        assert!(ok.stdout.contains("hello_lc"));

        // Non-zero exit code.
        let fail = run_workspace_command(&root, "exit 7", 5).expect("exit 7");
        assert_eq!(fail.exit_code, 7);
        assert!(!fail.timed_out);

        // Timeout handling.
        #[cfg(not(windows))]
        let timed = run_workspace_command(&root, "sleep 3", 1).expect("timeout cmd");
        #[cfg(windows)]
        let timed = run_workspace_command(&root, "ping -n 5 127.0.0.1 >nul", 1).expect("timeout cmd");
        assert!(timed.timed_out);
        assert_eq!(timed.exit_code, -1);

        let _ = fs::remove_dir_all(&root);
    }
}
