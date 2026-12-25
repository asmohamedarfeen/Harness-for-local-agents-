//! Deterministic task-to-model role classification.

use crate::profile::ModelRole;

/// Hints describing an incoming task for deterministic role routing.
#[derive(Debug, Clone, Default)]
pub struct TaskHints {
    pub prompt: String,
    pub has_image_or_pdf: bool,
    pub is_compaction_or_summary: bool,
    pub is_indexing: bool,
}

/// Keywords that deterministically route a task to [`ModelRole::Coder`].
const CODER_KEYWORDS: &[&str] = &[
    "code", "python", "script", "formula", "bug", "debug", "test", "xlsx",
];

/// Classifies a task into its target [`ModelRole`] using deterministic precedence:
///
/// 1. `has_image_or_pdf` -> [`ModelRole::Vision`]
/// 2. `is_indexing` -> [`ModelRole::Embedder`]
/// 3. `is_compaction_or_summary` -> [`ModelRole::Fast`]
/// 4. Code/formula/debug/test/xlsx keywords in prompt -> [`ModelRole::Coder`]
/// 5. Default fallback -> [`ModelRole::Planner`]
pub fn classify_role(hints: &TaskHints) -> ModelRole {
    if hints.has_image_or_pdf {
        return ModelRole::Vision;
    }
    if hints.is_indexing {
        return ModelRole::Embedder;
    }
    if hints.is_compaction_or_summary {
        return ModelRole::Fast;
    }

    let lower = hints.prompt.to_ascii_lowercase();
    if CODER_KEYWORDS.iter().any(|kw| lower.contains(kw)) {
        return ModelRole::Coder;
    }

    ModelRole::Planner
}
