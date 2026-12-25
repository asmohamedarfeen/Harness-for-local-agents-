//! 6-stage deny-first policy gate mirroring `config/policy.yaml` (`lc-policy`).
//!
//! Evaluation order:
//! 1. `Hooks` — verify hook script trust before any tool dispatch.
//! 2. `Deny` — destructive shell patterns, network egress tools, sensitive paths.
//! 3. `RoleMode` (read-only lock) — ensure `reviewer` role and `plan`/`reviewer` modes never write/exec.
//! 4. `Ask` — human approval rules for shell exec, non-sandbox python exec, and deliverable overwrites.
//! 5. `RoleMode` (sandbox/review) — `sandbox_auto` execution/writes and `request_review` writes.
//! 6. `Allow` — safe read-only inspection, OCR, and RAG tools.
//! Default: fail-closed (`Deny` in read-only modes, `Ask` in interactive/sandbox modes).

use lc_core::LcError;

/// RBAC roles defined in `config/policy.yaml`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    Admin,
    Engineer,
    Reviewer,
}

/// Execution permission modes defined in `config/policy.yaml`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PermissionMode {
    Plan,
    RequestReview,
    SandboxAuto,
    Reviewer,
}

/// Outcome decision returned by [`evaluate`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Decision {
    Allow,
    Ask,
    Deny,
}

/// Pipeline stage that produced a [`PolicyOutcome`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PolicyStage {
    Hooks,
    Deny,
    Ask,
    RoleMode,
    Allow,
    Sandbox,
}

/// Tool invocation request submitted to [`evaluate`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolRequest {
    pub tool_name: String,
    pub command_or_args: String,
    pub target_path: Option<String>,
    pub target_exists: bool,
    pub hook_trusted: bool,
}

impl ToolRequest {
    /// Creates a trusted [`ToolRequest`] with no target path.
    pub fn new(tool_name: impl Into<String>, command_or_args: impl Into<String>) -> Self {
        Self {
            tool_name: tool_name.into(),
            command_or_args: command_or_args.into(),
            target_path: None,
            target_exists: false,
            hook_trusted: true,
        }
    }

    /// Sets the target filesystem path for sensitive-path checks.
    pub fn with_target_path(mut self, path: impl Into<String>) -> Self {
        self.target_path = Some(path.into());
        self
    }

    /// Marks whether the target path already exists on disk.
    pub fn with_target_exists(mut self, exists: bool) -> Self {
        self.target_exists = exists;
        self
    }

    /// Sets whether the hook trust check succeeded.
    pub fn with_hook_trusted(mut self, trusted: bool) -> Self {
        self.hook_trusted = trusted;
        self
    }
}

/// Structured result of evaluating a [`ToolRequest`] against policy rules.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PolicyOutcome {
    pub decision: Decision,
    pub stage: PolicyStage,
    pub rule_id: &'static str,
    pub reason: &'static str,
}

impl PolicyOutcome {
    /// Converts a [`Decision::Deny`] outcome into [`LcError::PolicyDenied`].
    pub fn ensure_not_denied(self) -> Result<Self, LcError> {
        if self.decision == Decision::Deny {
            return Err(LcError::PolicyDenied(format!(
                "{}: {}",
                self.rule_id, self.reason
            )));
        }
        Ok(self)
    }
}

const DESTRUCTIVE_SHELL_PATTERNS: &[&str] = &[
    "rm -rf /",
    "mkfs",
    "dd if=",
    ":(){:|:&};:",
    "remove-item -recurse -force c:\\",
    "remove-item -recurse -force c:/",
    "format-volume",
    "del /s /q c:\\",
    "rd /s /q c:\\",
    "rmdir /s /q c:\\",
];
const NETWORK_TOOL_NAMES: &[&str] = &[
    "curl",
    "wget",
    "ssh",
    "scp",
    "nc",
    "ncat",
    "iwr",
    "irm",
    "invoke-webrequest",
    "invoke-restmethod",
    "bitsadmin",
    "certutil",
];
const ALLOW_READ_SAFE_TOOLS: &[&str] = &[
    "fs.read",
    "fs.search",
    "kb.search",
    "tools.load",
    "skill.read",
    "pdf.inspect",
    "pdf.ocr_page",
    "pid.tile_image",
    "vision.analyze_tile",
];
const EXPORT_TOOLS: &[&str] = &["docx.create_from_template", "xlsx.build_workbook"];

fn is_read_safe(tool_name: &str) -> bool {
    ALLOW_READ_SAFE_TOOLS.contains(&tool_name)
}

fn is_export_tool(tool_name: &str) -> bool {
    EXPORT_TOOLS.contains(&tool_name)
}

fn contains_network_tool(command_lower: &str) -> bool {
    for segment in command_lower.split(|c: char| matches!(c, ';' | '|' | '&' | '(' | ')' | '\n')) {
        let trimmed = segment.trim();
        if trimmed.is_empty() {
            continue;
        }
        let first_base = trimmed
            .split_whitespace()
            .next()
            .unwrap_or("")
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or("");
        let first_token = first_base.strip_suffix(".exe").unwrap_or(first_base);
        if NETWORK_TOOL_NAMES.contains(&first_token) {
            return true;
        }
    }
    false
}

fn is_dir_or_child(lower: &str, prefix: &str) -> bool {
    lower == prefix
        || lower
            .strip_prefix(prefix)
            .is_some_and(|rest| rest.starts_with('/'))
}

fn is_sensitive_path(raw_path: &str) -> bool {
    let normalized = raw_path.trim().replace('\\', "/");
    let lower = normalized.to_ascii_lowercase();

    const SENSITIVE_DIR_PREFIXES: &[&str] = &[
        "/etc",
        "/root",
        "/system",
        "/library/keychains",
        "c:/windows",
        "c:/program files",
        "c:/program files (x86)",
        "c:/programdata",
    ];
    if SENSITIVE_DIR_PREFIXES
        .iter()
        .any(|prefix| is_dir_or_child(&lower, prefix))
    {
        return true;
    }

    const CREDENTIAL_DIRS: &[&str] = &["/.ssh", "/.aws", "/.gnupg"];
    if CREDENTIAL_DIRS.iter().any(|dir| {
        lower.ends_with(dir) || lower.contains(&format!("{dir}/"))
    }) {
        return true;
    }

    let basename = lower.rsplit('/').next().unwrap_or(lower.as_str());
    if basename == ".env.example" {
        return false;
    }
    if basename == ".env" || basename.starts_with(".env.") {
        return true;
    }
    if lower.ends_with(".pem") || lower.ends_with(".key") {
        return true;
    }

    false
}

/// Evaluates a [`ToolRequest`] through the 6-stage deny-first policy gate.
pub fn evaluate(role: Role, mode: PermissionMode, request: &ToolRequest) -> PolicyOutcome {
    // Stage 1: Hooks trust gate.
    if !request.hook_trusted {
        return PolicyOutcome {
            decision: Decision::Deny,
            stage: PolicyStage::Hooks,
            rule_id: "hook_trust_failed",
            reason: "Untrusted hook script checksum or signature blocked execution.",
        };
    }

    // Stage 2: Explicit DENY rules (destructive shell, network egress, sensitive paths).
    let cmd_lower = request.command_or_args.to_ascii_lowercase();
    if DESTRUCTIVE_SHELL_PATTERNS
        .iter()
        .any(|pattern| cmd_lower.contains(pattern))
    {
        return PolicyOutcome {
            decision: Decision::Deny,
            stage: PolicyStage::Deny,
            rule_id: "deny_destructive_shell",
            reason: "Destructive system operation prohibited.",
        };
    }

    if contains_network_tool(&cmd_lower) {
        return PolicyOutcome {
            decision: Decision::Deny,
            stage: PolicyStage::Deny,
            rule_id: "deny_network_tools",
            reason: "External network egress tools are strictly blocked.",
        };
    }

    if let Some(path) = request.target_path.as_deref() {
        if is_sensitive_path(path) {
            return PolicyOutcome {
                decision: Decision::Deny,
                stage: PolicyStage::Deny,
                rule_id: "deny_sensitive_paths",
                reason: "Access to system directories, secrets, or private keys is denied.",
            };
        }
    }

    let tool = request.tool_name.trim();

    // Stage 3 (early read-only enforcement): lock Reviewer role and Plan/Reviewer modes
    // so they are always denied writes/exec rather than prompted via ASK.
    if role == Role::Reviewer && !matches!(mode, PermissionMode::Reviewer | PermissionMode::Plan) {
        return PolicyOutcome {
            decision: Decision::Deny,
            stage: PolicyStage::RoleMode,
            rule_id: "reviewer_mode_locked",
            reason: "Reviewer role may only operate in reviewer or plan mode.",
        };
    }

    if role == Role::Reviewer || matches!(mode, PermissionMode::Plan | PermissionMode::Reviewer) {
        if is_read_safe(tool) {
            return PolicyOutcome {
                decision: Decision::Allow,
                stage: PolicyStage::Allow,
                rule_id: "allow_read_safe",
                reason: "Read-only inspection and local OCR/RAG tools are safe.",
            };
        }
        return PolicyOutcome {
            decision: Decision::Deny,
            stage: PolicyStage::RoleMode,
            rule_id: "read_only_mode_denied",
            reason: "Write, execution, and unknown tools are denied in read-only mode.",
        };
    }

    // Stage 4: Explicit ASK rules.
    if tool == "shell.exec" {
        return PolicyOutcome {
            decision: Decision::Ask,
            stage: PolicyStage::Ask,
            rule_id: "ask_shell_exec",
            reason: "Human approval required before running shell commands.",
        };
    }

    if tool == "python.exec" && mode != PermissionMode::SandboxAuto {
        return PolicyOutcome {
            decision: Decision::Ask,
            stage: PolicyStage::Ask,
            rule_id: "ask_python_exec",
            reason: "Approval required outside sandbox_auto mode.",
        };
    }

    if is_export_tool(tool) || (tool == "fs.write" && request.target_exists) {
        return PolicyOutcome {
            decision: Decision::Ask,
            stage: PolicyStage::Ask,
            rule_id: "ask_overwrite_deliverable",
            reason: "Confirm before creating or overwriting deliverables.",
        };
    }

    // Stage 5: Role/Mode execution semantics (`SandboxAuto` vs `RequestReview`).
    if mode == PermissionMode::SandboxAuto {
        if tool == "python.exec" {
            return PolicyOutcome {
                decision: Decision::Allow,
                stage: PolicyStage::Sandbox,
                rule_id: "sandbox_python_exec",
                reason: "Allowed inside --network none sandbox workspace.",
            };
        }
        if tool == "fs.write" {
            return PolicyOutcome {
                decision: Decision::Allow,
                stage: PolicyStage::Sandbox,
                rule_id: "sandbox_workspace_write",
                reason: "New workspace draft write allowed inside sandbox.",
            };
        }
    }

    if mode == PermissionMode::RequestReview && tool == "fs.write" {
        return PolicyOutcome {
            decision: Decision::Ask,
            stage: PolicyStage::RoleMode,
            rule_id: "request_review_write",
            reason: "Human approval required before writing files in request_review mode.",
        };
    }

    // Stage 6: Explicit safe read ALLOW list.
    if is_read_safe(tool) {
        return PolicyOutcome {
            decision: Decision::Allow,
            stage: PolicyStage::Allow,
            rule_id: "allow_read_safe",
            reason: "Read-only inspection and local OCR/RAG tools are safe.",
        };
    }

    // Fail-closed default for unknown tools in interactive/sandbox modes.
    PolicyOutcome {
        decision: Decision::Ask,
        stage: PolicyStage::RoleMode,
        rule_id: "unknown_tool_fail_closed",
        reason: "Unknown tool requires explicit human approval.",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_hook_trust_failure_denies_first() {
        let req = ToolRequest::new("fs.read", "").with_hook_trusted(false);
        let outcome = evaluate(Role::Admin, PermissionMode::SandboxAuto, &req);
        assert_eq!(outcome.decision, Decision::Deny);
        assert_eq!(outcome.stage, PolicyStage::Hooks);
        assert_eq!(outcome.rule_id, "hook_trust_failed");
    }

    #[test]
    fn test_destructive_shell_patterns_denied() {
        let patterns = [
            "rm -rf /",
            "sudo rm -rf /var",
            "mkfs.ext4 /dev/sda1",
            "dd if=/dev/zero of=/dev/sda",
            ":(){:|:&};:",
        ];
        for cmd in patterns {
            let req = ToolRequest::new("shell.exec", cmd);
            let outcome = evaluate(Role::Admin, PermissionMode::RequestReview, &req);
            assert_eq!(outcome.decision, Decision::Deny, "expected deny for {cmd}");
            assert_eq!(outcome.rule_id, "deny_destructive_shell");
        }
    }

    #[test]
    fn test_network_tools_denied_including_exact_and_chained() {
        let cmds = [
            "curl",
            "curl https://example.com",
            "wget http://example.com/a",
            "ssh user@host",
            "scp a b",
            "nc -l 4444",
            "ncat 127.0.0.1 80",
            "echo ok && curl",
            "/usr/bin/wget",
        ];
        for cmd in cmds {
            let req = ToolRequest::new("shell.exec", cmd);
            let outcome = evaluate(Role::Engineer, PermissionMode::RequestReview, &req);
            assert_eq!(outcome.decision, Decision::Deny, "expected deny for {cmd}");
            assert_eq!(outcome.rule_id, "deny_network_tools");
        }
    }

    #[test]
    fn test_sensitive_paths_denied_and_env_example_allowed() {
        let denied = [
            "/etc/passwd",
            "/root/.ssh/id_rsa",
            "project/.env",
            "project/.env.local",
            "certs/server.PEM",
            "keys/private.key",
        ];
        for path in denied {
            let req = ToolRequest::new("fs.read", "").with_target_path(path);
            let outcome = evaluate(Role::Admin, PermissionMode::RequestReview, &req);
            assert_eq!(outcome.decision, Decision::Deny, "expected deny for {path}");
            assert_eq!(outcome.rule_id, "deny_sensitive_paths");
        }

        let env_example = ToolRequest::new("fs.read", "").with_target_path("project/.env.example");
        let outcome = evaluate(Role::Engineer, PermissionMode::RequestReview, &env_example);
        assert_eq!(outcome.decision, Decision::Allow);
        assert_eq!(outcome.rule_id, "allow_read_safe");
    }

    #[test]
    fn test_reviewer_locked_out_of_writes_exec_and_elevated_modes() {
        let write_req = ToolRequest::new("fs.write", "").with_target_path("out.md");
        assert_eq!(
            evaluate(Role::Reviewer, PermissionMode::Reviewer, &write_req).decision,
            Decision::Deny
        );
        assert_eq!(
            evaluate(Role::Reviewer, PermissionMode::Plan, &write_req).decision,
            Decision::Deny
        );

        let read_req = ToolRequest::new("fs.read", "").with_target_path("report.md");
        let locked = evaluate(Role::Reviewer, PermissionMode::SandboxAuto, &read_req);
        assert_eq!(locked.decision, Decision::Deny);
        assert_eq!(locked.rule_id, "reviewer_mode_locked");
        assert_eq!(
            evaluate(Role::Reviewer, PermissionMode::Reviewer, &read_req).decision,
            Decision::Allow
        );
    }

    #[test]
    fn test_plan_mode_allows_reads_and_denies_writes_and_exec() {
        let read_req = ToolRequest::new("kb.search", "pressure drop");
        assert_eq!(
            evaluate(Role::Engineer, PermissionMode::Plan, &read_req).decision,
            Decision::Allow
        );

        for tool in ["fs.write", "shell.exec", "python.exec", "docx.create_from_template"] {
            let req = ToolRequest::new(tool, "");
            let outcome = evaluate(Role::Engineer, PermissionMode::Plan, &req);
            assert_eq!(outcome.decision, Decision::Deny, "expected deny for {tool}");
            assert_eq!(outcome.stage, PolicyStage::RoleMode);
        }
    }

    #[test]
    fn test_sandbox_auto_allows_python_and_new_writes_asks_on_export_or_overwrite() {
        let py_req = ToolRequest::new("python.exec", "print(2+2)");
        let py_outcome = evaluate(Role::Engineer, PermissionMode::SandboxAuto, &py_req);
        assert_eq!(py_outcome.decision, Decision::Allow);
        assert_eq!(py_outcome.stage, PolicyStage::Sandbox);

        let new_write = ToolRequest::new("fs.write", "")
            .with_target_path("draft.md")
            .with_target_exists(false);
        let write_outcome = evaluate(Role::Engineer, PermissionMode::SandboxAuto, &new_write);
        assert_eq!(write_outcome.decision, Decision::Allow);
        assert_eq!(write_outcome.stage, PolicyStage::Sandbox);

        let overwrite = new_write.with_target_exists(true);
        let ow_outcome = evaluate(Role::Engineer, PermissionMode::SandboxAuto, &overwrite);
        assert_eq!(ow_outcome.decision, Decision::Ask);
        assert_eq!(ow_outcome.rule_id, "ask_overwrite_deliverable");

        let export = ToolRequest::new("docx.create_from_template", "report.docx");
        let export_outcome = evaluate(Role::Engineer, PermissionMode::SandboxAuto, &export);
        assert_eq!(export_outcome.decision, Decision::Ask);
        assert_eq!(export_outcome.rule_id, "ask_overwrite_deliverable");
    }

    #[test]
    fn test_request_review_asks_on_write_and_exec() {
        let write_req = ToolRequest::new("fs.write", "").with_target_path("new.txt");
        let write_outcome = evaluate(Role::Engineer, PermissionMode::RequestReview, &write_req);
        assert_eq!(write_outcome.decision, Decision::Ask);

        let py_req = ToolRequest::new("python.exec", "print(1)");
        let py_outcome = evaluate(Role::Engineer, PermissionMode::RequestReview, &py_req);
        assert_eq!(py_outcome.decision, Decision::Ask);
        assert_eq!(py_outcome.rule_id, "ask_python_exec");

        let sh_req = ToolRequest::new("shell.exec", "ls -la");
        let sh_outcome = evaluate(Role::Engineer, PermissionMode::RequestReview, &sh_req);
        assert_eq!(sh_outcome.decision, Decision::Ask);
        assert_eq!(sh_outcome.rule_id, "ask_shell_exec");
    }

    #[test]
    fn test_allow_read_safe_tools() {
        for tool in ALLOW_READ_SAFE_TOOLS {
            let req = ToolRequest::new(*tool, "");
            let outcome = evaluate(Role::Engineer, PermissionMode::RequestReview, &req);
            assert_eq!(outcome.decision, Decision::Allow, "expected allow for {tool}");
            assert_eq!(outcome.stage, PolicyStage::Allow);
            assert_eq!(outcome.rule_id, "allow_read_safe");
        }
    }

    #[test]
    fn test_unknown_tool_fails_closed() {
        let req = ToolRequest::new("custom.unknown_tool", "");
        assert_eq!(
            evaluate(Role::Engineer, PermissionMode::Plan, &req).decision,
            Decision::Deny
        );
        assert_eq!(
            evaluate(Role::Reviewer, PermissionMode::Reviewer, &req).decision,
            Decision::Deny
        );
        let rr = evaluate(Role::Engineer, PermissionMode::RequestReview, &req);
        assert_eq!(rr.decision, Decision::Ask);
        assert_eq!(rr.rule_id, "unknown_tool_fail_closed");
        let sa = evaluate(Role::Engineer, PermissionMode::SandboxAuto, &req);
        assert_eq!(sa.decision, Decision::Ask);
        assert_eq!(sa.rule_id, "unknown_tool_fail_closed");
    }

    #[test]
    fn test_windows_destructive_shell_patterns_denied() {
        let cmds = [
            "Remove-Item -Recurse -Force C:\\Users",
            "remove-item -recurse -force c:/temp",
            "Format-Volume -DriveLetter D",
            "del /s /q C:\\Windows\\System32",
            "rd /s /q C:\\Projects",
            "rmdir /s /q c:\\data",
        ];
        for cmd in cmds {
            let req = ToolRequest::new("shell.exec", cmd);
            let outcome = evaluate(Role::Admin, PermissionMode::RequestReview, &req);
            assert_eq!(outcome.decision, Decision::Deny, "expected deny for {cmd}");
            assert_eq!(outcome.rule_id, "deny_destructive_shell");
        }
    }

    #[test]
    fn test_windows_network_tools_denied() {
        let cmds = [
            "curl.exe https://example.com",
            "C:\\Windows\\System32\\curl.exe https://example.com",
            "iwr https://example.com",
            "irm https://example.com/script.ps1",
            "Invoke-WebRequest -Uri https://example.com",
            "Invoke-RestMethod -Uri https://example.com",
            "bitsadmin /transfer job https://example.com/a C:\\a",
            "certutil.exe -urlcache -split -f https://example.com/a a",
            "echo ok | iwr https://example.com",
        ];
        for cmd in cmds {
            let req = ToolRequest::new("shell.exec", cmd);
            let outcome = evaluate(Role::Engineer, PermissionMode::RequestReview, &req);
            assert_eq!(outcome.decision, Decision::Deny, "expected deny for {cmd}");
            assert_eq!(outcome.rule_id, "deny_network_tools");
        }
    }

    #[test]
    fn test_windows_and_macos_sensitive_paths_denied() {
        let denied = [
            "C:\\Windows",
            "C:\\Windows\\System32\\config\\SAM",
            "C:/Program Files",
            "C:\\Program Files\\App\\config.ini",
            "C:\\Program Files (x86)",
            "C:\\Program Files (x86)\\Tool\\a.dll",
            "C:\\ProgramData",
            "C:\\ProgramData\\Secrets\\db.conf",
            "/System",
            "/System/Library/CoreServices",
            "/Library/Keychains",
            "/Library/Keychains/System.keychain",
            "C:\\Users\\alice\\.ssh",
            "C:\\Users\\alice\\.ssh\\id_ed25519",
            "/Users/alice/.aws/credentials",
            "/Users/alice/.aws",
            "/home/alice/.gnupg/private-keys-v1.d",
            "C:\\Users\\alice\\.gnupg",
        ];
        for path in denied {
            let req = ToolRequest::new("fs.read", "").with_target_path(path);
            let outcome = evaluate(Role::Admin, PermissionMode::RequestReview, &req);
            assert_eq!(outcome.decision, Decision::Deny, "expected deny for {path}");
            assert_eq!(outcome.rule_id, "deny_sensitive_paths");
        }
    }
}
