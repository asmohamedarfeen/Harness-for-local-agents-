//! Deterministic 3-tier context compaction and static-first prompt assembly.

/// Single message tracked in the agent context window.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContextMessage {
    pub role: String,
    pub content: String,
    pub is_tool_output: bool,
    pub approx_tokens: usize,
    pub artifact_ref: Option<String>,
}

/// Compaction tier triggered by current context-window utilization.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CompactionTier {
    None,
    Tier1Prune,
    Tier2TailOffload,
    Tier3Summarize,
}

/// Output of [`compact_context`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompactionResult {
    pub tier: CompactionTier,
    pub messages: Vec<ContextMessage>,
    pub tokens_before: usize,
    pub tokens_after: usize,
    pub summary_required: bool,
}

const TIER1_PRUNE_TOOL_THRESHOLD: usize = 800;

/// Deterministic character-based token estimate (`ceil(len / 4)`).
pub fn estimate_tokens(text: &str) -> usize {
    text.len().saturating_add(3) / 4
}

fn total_tokens(messages: &[ContextMessage]) -> usize {
    messages.iter().fold(0usize, |acc, msg| acc.saturating_add(msg.approx_tokens))
}

fn select_tier(tokens_before: usize, budget_tokens: usize) -> CompactionTier {
    if budget_tokens == 0 {
        return if tokens_before == 0 {
            CompactionTier::None
        } else {
            CompactionTier::Tier3Summarize
        };
    }

    let lhs = (tokens_before as u128).saturating_mul(100);
    let budget = budget_tokens as u128;

    if lhs < budget.saturating_mul(55) {
        CompactionTier::None
    } else if lhs < budget.saturating_mul(70) {
        CompactionTier::Tier1Prune
    } else if lhs < budget.saturating_mul(82) {
        CompactionTier::Tier2TailOffload
    } else {
        CompactionTier::Tier3Summarize
    }
}

fn pruned_stub(artifact_ref: Option<&str>) -> ContextMessage {
    let ref_label = artifact_ref.unwrap_or("unpersisted");
    let content = format!("[Pruned — full output saved at {ref_label}]");
    let approx_tokens = estimate_tokens(&content);
    ContextMessage {
        role: "tool".to_string(),
        content,
        is_tool_output: true,
        approx_tokens,
        artifact_ref: artifact_ref.map(ToOwned::to_owned),
    }
}

/// Applies threshold-driven context compaction over `messages`.
///
/// - `< 55%`: [`CompactionTier::None`] (no changes)
/// - `>= 55% && < 70%`: [`CompactionTier::Tier1Prune`] (replace old tool outputs > 800 tokens
///   older than `keep_tail` with a compact reference stub)
/// - `>= 70% && < 82%`: [`CompactionTier::Tier2TailOffload`] (keep system messages and recent
///   `keep_tail`; offload older non-system messages, leaving tiny stubs for artifact-backed tool outputs)
/// - `>= 82%`: [`CompactionTier::Tier3Summarize`] (same offload as Tier 2 plus
///   `summary_required: true` so the caller invokes the `fast` local model)
pub fn compact_context(
    messages: Vec<ContextMessage>,
    budget_tokens: usize,
    keep_tail: usize,
) -> CompactionResult {
    let tokens_before = total_tokens(&messages);
    let tier = select_tier(tokens_before, budget_tokens);
    let tail_start = messages.len().saturating_sub(keep_tail);

    let compacted = match tier {
        CompactionTier::None => messages,
        CompactionTier::Tier1Prune => messages
            .into_iter()
            .enumerate()
            .map(|(idx, msg)| {
                if idx < tail_start
                    && msg.is_tool_output
                    && msg.approx_tokens > TIER1_PRUNE_TOOL_THRESHOLD
                {
                    pruned_stub(msg.artifact_ref.as_deref())
                } else {
                    msg
                }
            })
            .collect(),
        CompactionTier::Tier2TailOffload | CompactionTier::Tier3Summarize => messages
            .into_iter()
            .enumerate()
            .filter_map(|(idx, msg)| {
                if idx >= tail_start || msg.role.eq_ignore_ascii_case("system") {
                    Some(msg)
                } else if msg.is_tool_output && msg.artifact_ref.is_some() {
                    Some(pruned_stub(msg.artifact_ref.as_deref()))
                } else {
                    None
                }
            })
            .collect(),
    };

    let tokens_after = total_tokens(&compacted);
    let summary_required = tier == CompactionTier::Tier3Summarize;

    CompactionResult {
        tier,
        messages: compacted,
        tokens_before,
        tokens_after,
        summary_required,
    }
}

/// Assembles a byte-identical static-first prompt layout for KV prefix-cache reuse.
pub fn assemble_static_first_prompt(
    system_identity: &str,
    tool_catalog: &str,
    rules_manifest: &str,
    checkpoint: &str,
    pinned_constraints: &str,
    recent_tail: &str,
) -> String {
    format!(
        "[SYSTEM_IDENTITY]\n{system_identity}\n\n[TOOL_CATALOG]\n{tool_catalog}\n\n[RULES_MANIFEST]\n{rules_manifest}\n\n[CHECKPOINT]\n{checkpoint}\n\n[PINNED_CONSTRAINTS]\n{pinned_constraints}\n\n[RECENT_TAIL]\n{recent_tail}"
    )
}
