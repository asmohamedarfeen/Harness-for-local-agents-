//! Agent loop guardrails (turn cap, repeated-error circuit breaker) and policy/audit bridge.

use lc_audit::AuditChain;
use lc_core::{escape_json, LcError, TraceContext};
use lc_policy::{evaluate, Decision, PermissionMode, PolicyOutcome, PolicyStage, Role, ToolRequest};

use crate::tools::is_read_safe_tool;

/// Default maximum reasoning/tool turns allowed per task.
pub const DEFAULT_MAX_TURNS: u32 = 20;

/// Consecutive identical error threshold that trips the circuit breaker.
pub const MAX_CONSECUTIVE_ERRORS: u32 = 3;

/// Harness-level classification of a single evaluated tool call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HarnessStepOutcome {
    Allowed {
        read_safe: bool,
        outcome: PolicyOutcome,
    },
    NeedsApproval {
        outcome: PolicyOutcome,
    },
    Denied {
        outcome: PolicyOutcome,
    },
}

/// Enforces the per-task turn budget and repeated-error circuit breaker.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentLoopGuard {
    max_turns: u32,
    turn_count: u32,
    consecutive_errors: u32,
    last_error_key: Option<String>,
}

impl AgentLoopGuard {
    /// Creates a new [`AgentLoopGuard`] with the given turn ceiling.
    pub fn new(max_turns: u32) -> Self {
        Self {
            max_turns,
            turn_count: 0,
            consecutive_errors: 0,
            last_error_key: None,
        }
    }

    /// Advances the turn counter, failing with [`LcError::PolicyDenied`] at `max_turns`.
    pub fn next_turn(&mut self) -> Result<u32, LcError> {
        if self.turn_count >= self.max_turns {
            return Err(LcError::PolicyDenied(format!(
                "turn budget exhausted: max_turns={}",
                self.max_turns
            )));
        }
        self.turn_count = self.turn_count.saturating_add(1);
        Ok(self.turn_count)
    }

    /// Resets the repeated-error circuit breaker after a successful step.
    pub fn record_success(&mut self) {
        self.consecutive_errors = 0;
        self.last_error_key = None;
    }

    /// Records an error key and trips the circuit breaker on the 3rd consecutive identical error.
    pub fn record_error(&mut self, key: &str) -> Result<(), LcError> {
        if self.last_error_key.as_deref() == Some(key) {
            self.consecutive_errors = self.consecutive_errors.saturating_add(1);
        } else {
            self.last_error_key = Some(key.to_string());
            self.consecutive_errors = 1;
        }

        if self.consecutive_errors >= MAX_CONSECUTIVE_ERRORS {
            return Err(LcError::PolicyDenied(format!(
                "circuit breaker tripped after {} consecutive identical errors for '{key}'",
                self.consecutive_errors
            )));
        }

        Ok(())
    }

    /// Returns the number of turns consumed so far.
    pub fn turn_count(&self) -> u32 {
        self.turn_count
    }

    /// Returns the current consecutive identical error count.
    pub fn consecutive_errors(&self) -> u32 {
        self.consecutive_errors
    }
}

fn decision_str(decision: Decision) -> &'static str {
    match decision {
        Decision::Allow => "allow",
        Decision::Ask => "ask",
        Decision::Deny => "deny",
    }
}

fn stage_str(stage: PolicyStage) -> &'static str {
    match stage {
        PolicyStage::Hooks => "hooks",
        PolicyStage::Deny => "deny",
        PolicyStage::Ask => "ask",
        PolicyStage::RoleMode => "role_mode",
        PolicyStage::Allow => "allow",
        PolicyStage::Sandbox => "sandbox",
    }
}

/// Evaluates a tool request via `lc-policy` and appends a tamper-evident `"tool_policy"` audit record.
pub fn evaluate_tool_call(
    role: Role,
    mode: PermissionMode,
    request: &ToolRequest,
    ctx: &TraceContext,
    timestamp_ms: u64,
    audit: &mut AuditChain,
) -> HarnessStepOutcome {
    let outcome = evaluate(role, mode, request);
    let read_safe = is_read_safe_tool(&request.tool_name);

    let payload = format!(
        "{{\"tool_name\":\"{}\",\"decision\":\"{}\",\"stage\":\"{}\",\"rule_id\":\"{}\",\"read_safe\":{read_safe},\"reason\":\"{}\"}}",
        escape_json(&request.tool_name),
        decision_str(outcome.decision),
        stage_str(outcome.stage),
        escape_json(outcome.rule_id),
        escape_json(outcome.reason),
    );
    audit.append(ctx, timestamp_ms, "tool_policy", payload);

    match outcome.decision {
        Decision::Allow => HarnessStepOutcome::Allowed { read_safe, outcome },
        Decision::Ask => HarnessStepOutcome::NeedsApproval { outcome },
        Decision::Deny => HarnessStepOutcome::Denied { outcome },
    }
}
