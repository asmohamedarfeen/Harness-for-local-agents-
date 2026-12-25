//! Hardware-aware dual-profile router and sovereign local model client (`lc-router`).
//!
//! Uses only Rust `std` and local workspace crates (`lc-core`, `lc-sovereignty`).

pub mod classifier;
pub mod client;
pub mod profile;
pub mod scheduler;

pub use classifier::{classify_role, TaskHints};
pub use client::{
    build_chat_completions_payload, build_endpoint_url, post_local_chat, ChatRequest,
};
pub use profile::{
    detect_profile_id, load_hardware_profile, parse_hardware_profile, HardwareProfile, ModelRole,
    ModelSpec, SwapPolicy,
};
pub use scheduler::{DispatchPlan, ModelRouter};

#[cfg(test)]
mod tests {
    use super::*;
    use lc_core::LcError;
    use lc_sovereignty::EgressCounter;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::path::PathBuf;
    use std::thread;

    fn profile_path(name: &str) -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../../config/profiles")
            .join(format!("{name}.yaml"))
    }

    #[test]
    fn test_load_all_four_real_profiles() {
        let cases = [
            ("metal-24gb", "metal", SwapPolicy::SingleActiveHeavy, 1, true),
            ("cuda-24gb", "cuda", SwapPolicy::SingleActiveHeavy, 2, true),
            ("cuda-48gb", "cuda", SwapPolicy::ConcurrentResident, 12, true),
            ("cuda-80gb", "cuda", SwapPolicy::ConcurrentResident, 32, true),
        ];

        for (id, backend, policy, concurrency, caching) in cases {
            let profile = load_hardware_profile(&profile_path(id))
                .unwrap_or_else(|e| panic!("failed to load {id}.yaml: {e}"));
            assert_eq!(profile.profile_id, id);
            assert_eq!(profile.backend, backend);
            assert_eq!(profile.swap_policy, policy);
            assert_eq!(profile.max_concurrency, concurrency);
            assert_eq!(profile.prefix_caching, caching);
            assert_eq!(profile.models.len(), 5);
            assert!(profile.model_for(ModelRole::Planner).is_some());
            assert!(profile.model_for(ModelRole::Coder).is_some());
            assert!(profile.model_for(ModelRole::Vision).is_some());
            assert!(profile.model_for(ModelRole::Fast).is_some());
            assert!(profile.model_for(ModelRole::Embedder).is_some());
        }

        let metal = load_hardware_profile(&profile_path("metal-24gb")).unwrap();
        let vision = metal.model_for(ModelRole::Vision).unwrap();
        assert!(vision.supports_vision);
        assert!(!vision.supports_tools);
        assert_eq!(vision.vram_gb, Some(6.5));
        assert_eq!(vision.context_limit, Some(16384));
        assert_eq!(
            metal.model_for(ModelRole::Planner).unwrap().tool_grammar.as_deref(),
            Some("gbnf")
        );
    }

    #[test]
    fn test_external_url_rejected_on_profile_load() {
        let yaml = "\
profile_id: bad-profile
hardware:
  backend: cuda
  swap_policy: single_active_heavy
  max_concurrency: 1
models:
  planner:
    provider: openai
    base_url: https://api.openai.com/v1
    model_id: gpt-4o
";
        assert!(matches!(
            parse_hardware_profile(yaml),
            Err(LcError::SovereigntyViolation(_))
        ));
    }

    #[test]
    fn test_detect_profile_id_returns_known() {
        let id = detect_profile_id();
        assert!(
            matches!(id, "metal-24gb" | "cuda-24gb" | "cuda-48gb" | "cuda-80gb"),
            "unexpected detected profile: {id}"
        );
    }

    #[test]
    fn test_classifier_rules_and_precedence() {
        assert_eq!(
            classify_role(&TaskHints {
                prompt: "debug this python script".into(),
                has_image_or_pdf: true,
                is_compaction_or_summary: true,
                is_indexing: true,
            }),
            ModelRole::Vision
        );
        assert_eq!(
            classify_role(&TaskHints {
                prompt: "index documents".into(),
                is_indexing: true,
                is_compaction_or_summary: true,
                ..Default::default()
            }),
            ModelRole::Embedder
        );
        assert_eq!(
            classify_role(&TaskHints {
                prompt: "fix bug in xlsx formula".into(),
                is_compaction_or_summary: true,
                ..Default::default()
            }),
            ModelRole::Fast
        );

        for kw in ["code", "Python", "SCRIPT", "formula", "bug", "debug", "test", "xlsx"] {
            assert_eq!(
                classify_role(&TaskHints {
                    prompt: format!("Please handle {kw} task"),
                    ..Default::default()
                }),
                ModelRole::Coder,
                "keyword '{kw}' should classify as Coder"
            );
        }

        assert_eq!(
            classify_role(&TaskHints {
                prompt: "Draft a safety SOP checklist for unit shutdown".into(),
                ..Default::default()
            }),
            ModelRole::Planner
        );
    }

    #[test]
    fn test_single_active_heavy_swap_lock_and_exemptions() {
        let profile = load_hardware_profile(&profile_path("metal-24gb")).unwrap();
        let mut router = ModelRouter::new(profile);

        // Load Fast and Embedder first — exempt from swaps
        let p_fast = router.select(ModelRole::Fast).unwrap();
        assert!(p_fast.evicted_model_ids.is_empty());
        assert_eq!(p_fast.swap_count, 0);

        let p_emb = router.select(ModelRole::Embedder).unwrap();
        assert!(p_emb.evicted_model_ids.is_empty());
        assert_eq!(p_emb.swap_count, 0);
        assert!(router.loaded_heavy_models().is_empty());

        // Load Planner (heavy) — no heavy evicted
        let p_plan = router.select(ModelRole::Planner).unwrap();
        assert!(p_plan.evicted_model_ids.is_empty());
        assert_eq!(p_plan.swap_count, 0);
        assert_eq!(router.loaded_heavy_models(), vec!["qwen3:14b-q4_K_M"]);

        // Re-select Planner — no swap
        let p_plan_again = router.select(ModelRole::Planner).unwrap();
        assert!(p_plan_again.evicted_model_ids.is_empty());
        assert_eq!(p_plan_again.swap_count, 0);

        // Load Fast again — must NOT evict Planner
        let p_fast_again = router.select(ModelRole::Fast).unwrap();
        assert!(p_fast_again.evicted_model_ids.is_empty());
        assert_eq!(p_fast_again.swap_count, 0);
        assert_eq!(router.loaded_heavy_models(), vec!["qwen3:14b-q4_K_M"]);

        // Load Coder (heavy) — evicts Planner, leaves Fast/Embedder loaded
        let p_coder = router.select(ModelRole::Coder).unwrap();
        assert_eq!(p_coder.evicted_model_ids, vec!["qwen3:14b-q4_K_M"]);
        assert_eq!(p_coder.swap_count, 1);
        assert_eq!(router.swap_count(), 1);
        assert_eq!(router.loaded_heavy_models(), vec!["qwen2.5-coder:14b-q4_K_M"]);

        // Load Vision (heavy) — evicts Coder
        let p_vision = router.select(ModelRole::Vision).unwrap();
        assert_eq!(p_vision.evicted_model_ids, vec!["qwen2.5-coder:14b-q4_K_M"]);
        assert_eq!(p_vision.swap_count, 2);
        assert_eq!(router.loaded_heavy_models(), vec!["qwen2.5vl:7b-q4_K_M"]);

        let status = router.status_json();
        assert!(status.contains("\"profile_id\":\"metal-24gb\""));
        assert!(status.contains("\"swap_count\":2"));
        assert!(status.contains("\"fast\""));
        assert!(status.contains("\"embedder\""));
        assert!(status.contains("\"vision\""));
    }

    #[test]
    fn test_concurrent_resident_zero_swaps() {
        let profile = load_hardware_profile(&profile_path("cuda-48gb")).unwrap();
        let mut router = ModelRouter::new(profile);

        for role in [
            ModelRole::Planner,
            ModelRole::Coder,
            ModelRole::Vision,
            ModelRole::Fast,
            ModelRole::Embedder,
        ] {
            let plan = router.select(role).unwrap();
            assert!(plan.evicted_model_ids.is_empty());
            assert_eq!(plan.swap_count, 0);
            assert_eq!(plan.swap_policy, SwapPolicy::ConcurrentResident);
        }

        assert_eq!(router.swap_count(), 0);
        assert_eq!(router.loaded_heavy_models().len(), 3);
    }

    #[test]
    fn test_payload_builder_native_and_fallback() {
        let native = ChatRequest {
            model_id: "qwen3:14b-q4_K_M".into(),
            prompt: "Hello \"world\"".into(),
            system_prompt: "You are helpful.".into(),
            supports_tools: true,
        };
        let native_json = build_chat_completions_payload(&native);
        assert!(native_json.contains("\"model\":\"qwen3:14b-q4_K_M\""));
        assert!(native_json.contains("\"content\":\"Hello \\\"world\\\"\""));
        assert!(!native_json.contains("tool_call"));

        let fallback = ChatRequest {
            model_id: "qwen2.5vl:7b-q4_K_M".into(),
            prompt: "Inspect diagram".into(),
            system_prompt: "Vision assistant.".into(),
            supports_tools: false,
        };
        let fallback_json = build_chat_completions_payload(&fallback);
        assert!(fallback_json.contains("tool_call"));
        assert!(fallback_json.contains("Vision assistant."));
    }

    #[test]
    fn test_build_endpoint_url_normalization_and_validation() {
        assert_eq!(
            build_endpoint_url("http://127.0.0.1:11434").unwrap(),
            "http://127.0.0.1:11434/v1/chat/completions"
        );
        assert_eq!(
            build_endpoint_url("http://vllm-text:8000/v1/").unwrap(),
            "http://vllm-text:8000/v1/chat/completions"
        );
        assert_eq!(
            build_endpoint_url("http://localhost:8000/v1/chat/completions").unwrap(),
            "http://localhost:8000/v1/chat/completions"
        );
        assert!(matches!(
            build_endpoint_url("https://api.anthropic.com/v1"),
            Err(LcError::SovereigntyViolation(_))
        ));
    }

    #[test]
    fn test_post_local_chat_blocks_external_url() {
        let mut egress = EgressCounter::new();
        let req = ChatRequest {
            model_id: "qwen3:14b-q4_K_M".into(),
            prompt: "ping".into(),
            system_prompt: "sys".into(),
            supports_tools: true,
        };
        let err = post_local_chat("https://api.openai.com/v1", &req, &mut egress).unwrap_err();
        assert!(matches!(err, LcError::SovereigntyViolation(_)));
        assert_eq!(egress.blocked_attempts(), 1);
        assert_eq!(egress.allowed_local_calls(), 0);
        assert!(egress.assert_zero_egress().is_ok());
    }

    #[test]
    fn test_post_local_chat_against_loopback_listener() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 2048];
            let n = stream.read(&mut buf).unwrap();
            let req_text = String::from_utf8_lossy(&buf[..n]).to_string();
            assert!(req_text.starts_with("POST /v1/chat/completions HTTP/1.1"));
            let body = "{\"choices\":[{\"message\":{\"content\":\"pong\"}}]}";
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            stream.write_all(resp.as_bytes()).unwrap();
        });

        let mut egress = EgressCounter::new();
        let req = ChatRequest {
            model_id: "qwen3:14b-q4_K_M".into(),
            prompt: "ping".into(),
            system_prompt: "sys".into(),
            supports_tools: true,
        };
        let base_url = format!("http://127.0.0.1:{}", addr.port());
        let body = post_local_chat(&base_url, &req, &mut egress).unwrap();
        assert!(body.contains("pong"));
        assert_eq!(egress.allowed_local_calls(), 1);
        assert_eq!(egress.blocked_attempts(), 0);
        assert!(egress.assert_zero_egress().is_ok());
        handle.join().unwrap();
    }
}
