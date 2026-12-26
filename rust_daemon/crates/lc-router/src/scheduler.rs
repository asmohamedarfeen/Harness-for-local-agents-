//! Hardware-aware model scheduler and swap-lock enforcement.

use lc_core::{escape_json, LcError};

use crate::profile::{HardwareProfile, ModelRole, SwapPolicy};

/// Execution plan emitted by [`ModelRouter::select`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DispatchPlan {
    pub role: ModelRole,
    pub model_id: String,
    pub provider: String,
    pub base_url: Option<String>,
    pub context_limit: Option<u32>,
    pub think: Option<bool>,
    pub is_heavy: bool,
    pub supports_tools: bool,
    pub evicted_model_ids: Vec<String>,
    pub swap_count: u64,
    pub swap_policy: SwapPolicy,
}

/// Stateful router enforcing the active profile's [`SwapPolicy`].
#[derive(Debug, Clone)]
pub struct ModelRouter {
    profile: HardwareProfile,
    loaded_models: Vec<ModelRole>,
    swap_count: u64,
}

impl ModelRouter {
    /// Creates a new [`ModelRouter`] with no models loaded yet.
    pub fn new(profile: HardwareProfile) -> Self {
        Self {
            profile,
            loaded_models: Vec::new(),
            swap_count: 0,
        }
    }

    /// Returns a reference to the active [`HardwareProfile`].
    pub fn profile(&self) -> &HardwareProfile {
        &self.profile
    }

    /// Returns the cumulative count of heavy model evictions performed.
    pub fn swap_count(&self) -> u64 {
        self.swap_count
    }

    /// Returns the `model_id` values of all currently loaded heavy models.
    pub fn loaded_heavy_models(&self) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        for role in &self.loaded_models {
            if let Some(spec) = self.profile.model_for(*role) {
                if !spec.effective_is_heavy() {
                    continue;
                }
                if !out.contains(&spec.model_id) {
                    out.push(spec.model_id.clone());
                }
            }
        }
        out
    }

    /// Selects and prepares the model for `role`, applying the profile's [`SwapPolicy`].
    ///
    /// Under [`SwapPolicy::SingleActiveHeavy`], selecting a heavy role evicts any other
    /// loaded heavy role while leaving [`ModelRole::Fast`] and [`ModelRole::Embedder`]
    /// resident unless overridden by `is_heavy: true` in the profile. Under
    /// [`SwapPolicy::ConcurrentResident`], no models are ever evicted.
    pub fn select(&mut self, role: ModelRole) -> Result<DispatchPlan, LcError> {
        let spec = self.profile.model_for(role).ok_or_else(|| {
            LcError::Config(format!(
                "profile '{}' has no model configured for role '{}'",
                self.profile.profile_id,
                role.as_str()
            ))
        })?;

        let target_is_heavy = spec.effective_is_heavy();
        let mut evicted_model_ids = Vec::new();
        if self.profile.swap_policy == SwapPolicy::SingleActiveHeavy && target_is_heavy {
            let mut remaining = Vec::with_capacity(self.loaded_models.len());
            let target_model_id = spec.model_id.as_str();
            for loaded in self.loaded_models.drain(..) {
                let loaded_spec = self.profile.model_for(loaded);
                let loaded_is_heavy = loaded_spec
                    .map(|s| s.effective_is_heavy())
                    .unwrap_or_else(|| loaded.is_heavy());
                let same_model = loaded_spec
                    .map(|s| s.model_id == target_model_id)
                    .unwrap_or(false);
                if loaded_is_heavy && loaded != role && !same_model {
                    if let Some(evicted_spec) = loaded_spec {
                        evicted_model_ids.push(evicted_spec.model_id.clone());
                    }
                    self.swap_count += 1;
                } else {
                    remaining.push(loaded);
                }
            }
            self.loaded_models = remaining;
        }

        if !self.loaded_models.contains(&role) {
            self.loaded_models.push(role);
        }

        Ok(DispatchPlan {
            role,
            model_id: spec.model_id.clone(),
            provider: spec.provider.clone(),
            base_url: spec.base_url.clone(),
            context_limit: spec.context_limit,
            think: spec.think,
            is_heavy: target_is_heavy,
            supports_tools: spec.supports_tools,
            evicted_model_ids,
            swap_count: self.swap_count,
            swap_policy: self.profile.swap_policy,
        })
    }

    /// Returns a compact single-line JSON snapshot of router residency and swap state.
    pub fn status_json(&self) -> String {
        let loaded_roles = self
            .loaded_models
            .iter()
            .map(|r| format!("\"{}\"", escape_json(r.as_str())))
            .collect::<Vec<_>>()
            .join(",");

        let loaded_heavy = self
            .loaded_heavy_models()
            .into_iter()
            .map(|id| format!("\"{}\"", escape_json(&id)))
            .collect::<Vec<_>>()
            .join(",");

        format!(
            "{{\"profile_id\":\"{}\",\"backend\":\"{}\",\"swap_policy\":\"{}\",\"max_concurrency\":{},\"prefix_caching\":{},\"swap_count\":{},\"loaded_roles\":[{}],\"loaded_heavy_models\":[{}]}}",
            escape_json(&self.profile.profile_id),
            escape_json(&self.profile.backend),
            escape_json(self.profile.swap_policy.as_str()),
            self.profile.max_concurrency,
            self.profile.prefix_caching,
            self.swap_count,
            loaded_roles,
            loaded_heavy,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::profile::parse_hardware_profile;

    #[test]
    fn cuda_8gb_evicts_fast_when_switching_with_planner() {
        let yaml = r#"
profile_id: cuda-8gb
hardware:
  backend: cuda
  memory_gb: 8
  swap_policy: single_active_heavy
  max_concurrency: 1
  prefix_caching: true
models:
  planner:
    provider: ollama
    base_url: http://127.0.0.1:11434
    model_id: qwen3:8b
    context_limit: 8192
    supports_tools: true
    think: true
    is_heavy: true
  fast:
    provider: ollama
    base_url: http://127.0.0.1:11434
    model_id: qwen3:4b
    context_limit: 4096
    supports_tools: true
    think: false
    is_heavy: true
  embedder:
    provider: ollama
    base_url: http://127.0.0.1:11434
    model_id: nomic-embed-text
    supports_tools: false
"#;

        let profile = parse_hardware_profile(yaml).expect("profile should parse");
        let mut router = ModelRouter::new(profile);

        let fast_plan = router.select(ModelRole::Fast).unwrap();
        assert_eq!(fast_plan.context_limit, Some(4096));
        assert_eq!(fast_plan.think, Some(false));
        assert!(fast_plan.is_heavy);
        assert!(fast_plan.evicted_model_ids.is_empty());
        assert_eq!(router.loaded_heavy_models(), vec!["qwen3:4b"]);

        let embed_plan = router.select(ModelRole::Embedder).unwrap();
        assert!(!embed_plan.is_heavy);
        assert!(embed_plan.evicted_model_ids.is_empty());
        assert_eq!(router.loaded_heavy_models(), vec!["qwen3:4b"]);

        let planner_plan = router.select(ModelRole::Planner).unwrap();
        assert_eq!(planner_plan.context_limit, Some(8192));
        assert_eq!(planner_plan.think, Some(true));
        assert!(planner_plan.is_heavy);
        assert_eq!(planner_plan.evicted_model_ids, vec!["qwen3:4b"]);
        assert_eq!(planner_plan.swap_count, 1);
        assert_eq!(router.loaded_heavy_models(), vec!["qwen3:8b"]);

        let fast_again = router.select(ModelRole::Fast).unwrap();
        assert_eq!(fast_again.evicted_model_ids, vec!["qwen3:8b"]);
        assert_eq!(fast_again.swap_count, 2);
        assert_eq!(router.loaded_heavy_models(), vec!["qwen3:4b"]);
    }
}
