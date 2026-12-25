//! Sovereign agent state machine, compaction, tool catalog, and harness loop (`lc-agent`).
//!
//! Built strictly on Rust `std` plus local workspace crates (`lc-core`, `lc-audit`, `lc-policy`).

pub mod compactor;
pub mod loop_engine;
pub mod state;
pub mod tools;

pub use compactor::{
    assemble_static_first_prompt, compact_context, estimate_tokens, CompactionResult,
    CompactionTier, ContextMessage,
};
pub use loop_engine::{
    evaluate_tool_call, AgentLoopGuard, HarnessStepOutcome, DEFAULT_MAX_TURNS,
    MAX_CONSECUTIVE_ERRORS,
};
pub use state::{TaskState, TaskStateMachine};
pub use tools::{
    is_read_safe_tool, lookup_tool, partition_batch, render_compact_catalog, ToolDef, ToolSafety,
    EAGER_TOOLS, LAZY_CATALOG,
};

#[cfg(test)]
mod tests {
    use super::*;
    use lc_audit::AuditChain;
    use lc_core::{LcError, TraceContext};
    use lc_policy::{PermissionMode, Role, ToolRequest};

    fn make_msg(role: &str, tokens: usize, is_tool_output: bool, artifact_ref: Option<&str>) -> ContextMessage {
        ContextMessage {
            role: role.to_string(),
            content: "x".repeat(tokens * 4),
            is_tool_output,
            approx_tokens: tokens,
            artifact_ref: artifact_ref.map(ToOwned::to_owned),
        }
    }

    #[test]
    fn test_task_state_machine_valid_happy_path_and_history() {
        let mut sm = TaskStateMachine::new();
        assert_eq!(sm.state(), TaskState::Created);
        assert!(!sm.state().is_terminal());

        let path = [
            TaskState::Planning,
            TaskState::AwaitingPlanApproval,
            TaskState::Planning,
            TaskState::AwaitingPlanApproval,
            TaskState::Executing,
            TaskState::Compacting,
            TaskState::Executing,
            TaskState::AwaitingPermission,
            TaskState::Paused,
            TaskState::Executing,
            TaskState::Verifying,
            TaskState::Executing,
            TaskState::Failed,
            TaskState::Executing,
            TaskState::Verifying,
            TaskState::Completed,
        ];

        for next in path {
            assert!(sm.transition(next).is_ok(), "expected valid transition to {next:?}");
            assert_eq!(sm.state(), next);
        }

        assert!(sm.state().is_terminal());
        assert_eq!(sm.history().len(), path.len() + 1);
        assert_eq!(sm.history()[0], TaskState::Created);
        assert_eq!(sm.history()[sm.history().len() - 1], TaskState::Completed);
    }

    #[test]
    fn test_task_state_machine_rejects_invalid_transitions() {
        let mut sm = TaskStateMachine::new();
        assert!(matches!(
            sm.transition(TaskState::Executing),
            Err(LcError::InvalidInput(_))
        ));
        assert!(matches!(
            sm.transition(TaskState::Completed),
            Err(LcError::InvalidInput(_))
        ));

        assert!(sm.transition(TaskState::Planning).is_ok());
        assert!(sm.transition(TaskState::AwaitingPlanApproval).is_ok());
        assert!(sm.transition(TaskState::Cancelled).is_ok());
        assert!(TaskState::Cancelled.is_terminal());
        assert!(matches!(
            sm.transition(TaskState::Executing),
            Err(LcError::InvalidInput(_))
        ));
    }

    #[test]
    fn test_task_state_as_str() {
        assert_eq!(TaskState::Created.as_str(), "CREATED");
        assert_eq!(
            TaskState::AwaitingPlanApproval.as_str(),
            "AWAITING_PLAN_APPROVAL"
        );
        assert_eq!(TaskState::AwaitingPermission.as_str(), "AWAITING_PERMISSION");
        assert_eq!(TaskState::Completed.as_str(), "COMPLETED");
        assert_eq!(TaskState::Cancelled.as_str(), "CANCELLED");
    }

    #[test]
    fn test_estimate_tokens() {
        assert_eq!(estimate_tokens(""), 0);
        assert_eq!(estimate_tokens("a"), 1);
        assert_eq!(estimate_tokens("abcd"), 1);
        assert_eq!(estimate_tokens("abcde"), 2);
    }

    #[test]
    fn test_compaction_tier_none_below_55_percent() {
        let msgs = vec![
            make_msg("system", 1000, false, None),
            make_msg("tool", 1500, true, Some("art://1")),
            make_msg("user", 1000, false, None),
        ];
        // 3500 / 10000 = 35%
        let result = compact_context(msgs.clone(), 10_000, 1);
        assert_eq!(result.tier, CompactionTier::None);
        assert_eq!(result.tokens_before, 3500);
        assert_eq!(result.tokens_after, 3500);
        assert!(!result.summary_required);
        assert_eq!(result.messages, msgs);
    }

    #[test]
    fn test_compaction_tier1_prune_between_55_and_70_percent() {
        let msgs = vec![
            make_msg("system", 500, false, None),
            make_msg("tool", 1500, true, Some("art://old-big")),
            make_msg("tool", 600, true, Some("art://old-small")),
            make_msg("user", 1400, false, None),
            make_msg("tool", 1600, true, Some("art://tail-big")),
        ];
        // 5600 / 10000 = 56% -> Tier1Prune, keep_tail = 1
        let result = compact_context(msgs, 10_000, 1);
        assert_eq!(result.tier, CompactionTier::Tier1Prune);
        assert!(!result.summary_required);
        assert_eq!(result.tokens_before, 5600);
        assert!(result.tokens_after < result.tokens_before);
        assert_eq!(result.messages.len(), 5);
        assert_eq!(
            result.messages[1].content,
            "[Pruned — full output saved at art://old-big]"
        );
        // Old small tool output (<= 800 tokens) preserved
        assert_eq!(result.messages[2].approx_tokens, 600);
        // Tail big tool output preserved
        assert_eq!(result.messages[4].approx_tokens, 1600);
    }

    #[test]
    fn test_compaction_tier2_tail_offload_between_70_and_82_percent() {
        let msgs = vec![
            make_msg("system", 1000, false, None),
            make_msg("assistant", 2000, false, None),
            make_msg("tool", 2500, true, Some("art://tbl-1")),
            make_msg("user", 1000, false, None),
            make_msg("assistant", 800, false, None),
        ];
        // 7300 / 10000 = 73% -> Tier2TailOffload, keep_tail = 2
        let result = compact_context(msgs, 10_000, 2);
        assert_eq!(result.tier, CompactionTier::Tier2TailOffload);
        assert!(!result.summary_required);
        assert_eq!(result.tokens_before, 7300);
        assert!(result.tokens_after < 2900);
        assert_eq!(result.messages.len(), 4);
        assert_eq!(result.messages[0].role, "system");
        assert_eq!(
            result.messages[1].content,
            "[Pruned — full output saved at art://tbl-1]"
        );
        assert_eq!(result.messages[2].role, "user");
        assert_eq!(result.messages[3].role, "assistant");
    }

    #[test]
    fn test_compaction_tier3_summarize_at_or_above_82_percent() {
        let msgs = vec![
            make_msg("system", 1000, false, None),
            make_msg("assistant", 4000, false, None),
            make_msg("tool", 2200, true, None),
            make_msg("user", 1000, false, None),
        ];
        // 8200 / 10000 = 82% -> Tier3Summarize
        let result = compact_context(msgs, 10_000, 1);
        assert_eq!(result.tier, CompactionTier::Tier3Summarize);
        assert!(result.summary_required);
        assert_eq!(result.tokens_before, 8200);
        assert_eq!(result.tokens_after, 2000);
        assert_eq!(result.messages.len(), 2);
        assert_eq!(result.messages[0].role, "system");
        assert_eq!(result.messages[1].role, "user");
    }

    #[test]
    fn test_compaction_zero_budget_edge_case() {
        let empty = compact_context(Vec::new(), 0, 1);
        assert_eq!(empty.tier, CompactionTier::None);
        assert!(!empty.summary_required);

        let nonempty = compact_context(vec![make_msg("user", 10, false, None)], 0, 0);
        assert_eq!(nonempty.tier, CompactionTier::Tier3Summarize);
        assert!(nonempty.summary_required);
    }

    #[test]
    fn test_assemble_static_first_prompt_prefix_stability() {
        let p1 = assemble_static_first_prompt(
            "LocalCodex",
            "fs.read,fs.write",
            "deny-first",
            "ckpt-1",
            "offline only",
            "turn 1",
        );
        let p2 = assemble_static_first_prompt(
            "LocalCodex",
            "fs.read,fs.write",
            "deny-first",
            "ckpt-2",
            "offline only",
            "turn 2",
        );

        let sys_pos = p1.find("[SYSTEM_IDENTITY]").unwrap_or(usize::MAX);
        let cat_pos = p1.find("[TOOL_CATALOG]").unwrap_or(usize::MAX);
        let rules_pos = p1.find("[RULES_MANIFEST]").unwrap_or(usize::MAX);
        let ckpt_pos = p1.find("[CHECKPOINT]").unwrap_or(usize::MAX);
        let pin_pos = p1.find("[PINNED_CONSTRAINTS]").unwrap_or(usize::MAX);
        let tail_pos = p1.find("[RECENT_TAIL]").unwrap_or(usize::MAX);
        assert!(sys_pos < cat_pos && cat_pos < rules_pos && rules_pos < ckpt_pos);
        assert!(ckpt_pos < pin_pos && pin_pos < tail_pos);

        let prefix_len = p1.find("[CHECKPOINT]").unwrap_or(0);
        assert!(prefix_len > 0);
        assert_eq!(&p1[..prefix_len], &p2[..prefix_len]);
    }

    #[test]
    fn test_eager_tools_and_catalog_render() {
        let names: Vec<&str> = EAGER_TOOLS.iter().map(|t| t.name).collect();
        assert_eq!(
            names,
            vec!["fs.read", "fs.edit", "fs.write", "fs.search", "kb.search", "tools.load"]
        );
        assert!(EAGER_TOOLS.iter().all(|t| t.eager));
        assert!(LAZY_CATALOG.iter().all(|t| !t.eager));
        assert!(LAZY_CATALOG.iter().any(|t| t.name == "pdf.ocr_page"));
        assert!(LAZY_CATALOG.iter().any(|t| t.name == "libreoffice.to_pdf"));

        let catalog = render_compact_catalog();
        assert!(catalog.contains("fs.read [R]"));
        assert!(catalog.contains("fs.write [W]"));
        assert!(catalog.contains("pdf.ocr_page [R]"));
        assert!(catalog.contains("docx.create_from_template [W]"));
    }

    #[test]
    fn test_partition_batch_separates_reads_and_mutating() {
        let batch = vec![
            ToolRequest::new("fs.read", "a.md"),
            ToolRequest::new("fs.write", "b.md"),
            ToolRequest::new("kb.search", "valve"),
            ToolRequest::new("python.exec", "print(1)"),
            ToolRequest::new("pdf.inspect", "doc.pdf"),
            ToolRequest::new("custom.unknown", "arg"),
        ];

        let (reads, writes) = partition_batch(&batch);
        let read_names: Vec<&str> = reads.iter().map(|r| r.tool_name.as_str()).collect();
        let write_names: Vec<&str> = writes.iter().map(|r| r.tool_name.as_str()).collect();

        assert_eq!(read_names, vec!["fs.read", "kb.search", "pdf.inspect"]);
        assert_eq!(
            write_names,
            vec!["fs.write", "python.exec", "custom.unknown"]
        );
    }

    #[test]
    fn test_loop_guard_turn_cap() {
        let mut guard = AgentLoopGuard::new(DEFAULT_MAX_TURNS);
        for expected in 1..=DEFAULT_MAX_TURNS {
            assert_eq!(guard.next_turn(), Ok(expected));
        }
        assert_eq!(guard.turn_count(), DEFAULT_MAX_TURNS);
        assert!(matches!(guard.next_turn(), Err(LcError::PolicyDenied(_))));
    }

    #[test]
    fn test_loop_guard_circuit_breaker_and_reset() {
        let mut guard = AgentLoopGuard::new(DEFAULT_MAX_TURNS);
        assert_eq!(guard.record_error("timeout"), Ok(()));
        assert_eq!(guard.consecutive_errors(), 1);
        assert_eq!(guard.record_error("timeout"), Ok(()));
        assert_eq!(guard.consecutive_errors(), 2);

        // Success resets counter.
        guard.record_success();
        assert_eq!(guard.consecutive_errors(), 0);

        // Different error resets streak to 1.
        assert_eq!(guard.record_error("timeout"), Ok(()));
        assert_eq!(guard.record_error("timeout"), Ok(()));
        assert_eq!(guard.record_error("syntax"), Ok(()));
        assert_eq!(guard.consecutive_errors(), 1);

        // 3rd consecutive identical error trips circuit breaker.
        assert_eq!(guard.record_error("syntax"), Ok(()));
        assert!(matches!(
            guard.record_error("syntax"),
            Err(LcError::PolicyDenied(_))
        ));
        assert_eq!(guard.consecutive_errors(), MAX_CONSECUTIVE_ERRORS);
    }

    #[test]
    fn test_evaluate_tool_call_writes_tamper_evident_audit_chain() {
        let mut audit = AuditChain::new();
        let ctx = TraceContext::new("tr-agent-1", "task-agent-1");

        let allow_req = ToolRequest::new("fs.read", "notes.md");
        let allow_res = evaluate_tool_call(
            Role::Engineer,
            PermissionMode::RequestReview,
            &allow_req,
            &ctx,
            1000,
            &mut audit,
        );
        assert!(matches!(
            allow_res,
            HarnessStepOutcome::Allowed {
                read_safe: true,
                ..
            }
        ));

        let ask_req = ToolRequest::new("fs.write", "draft.md").with_target_path("draft.md");
        let ask_res = evaluate_tool_call(
            Role::Engineer,
            PermissionMode::RequestReview,
            &ask_req,
            &ctx,
            1001,
            &mut audit,
        );
        assert!(matches!(ask_res, HarnessStepOutcome::NeedsApproval { .. }));

        let deny_req = ToolRequest::new("shell.exec", "curl https://example.com");
        let deny_res = evaluate_tool_call(
            Role::Engineer,
            PermissionMode::SandboxAuto,
            &deny_req,
            &ctx,
            1002,
            &mut audit,
        );
        assert!(matches!(deny_res, HarnessStepOutcome::Denied { .. }));

        assert_eq!(audit.records().len(), 3);
        assert!(audit.records().iter().all(|r| r.event_type == "tool_policy"));
        assert!(audit.records()[0].payload.contains("\"decision\":\"allow\""));
        assert!(audit.records()[1].payload.contains("\"decision\":\"ask\""));
        assert!(audit.records()[2].payload.contains("\"decision\":\"deny\""));
        assert!(audit.verify_all().is_ok());
    }
}
