//! Hardware-aware dual-profile router and sovereign local model client (`lc-router`).
//!
//! Uses only Rust `std` and local workspace crates (`lc-core`, `lc-sovereignty`).

pub mod balancer;
pub mod classifier;
pub mod client;
pub mod profile;
pub mod scheduler;

pub use balancer::*;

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
    fn test_load_all_five_real_profiles() {
        let cases = [
            ("metal-24gb", "metal", SwapPolicy::SingleActiveHeavy, 1, true, 7, false, true),
            ("cuda-8gb", "cuda", SwapPolicy::SingleActiveHeavy, 1, true, 6, true, false),
            ("cuda-24gb", "cuda", SwapPolicy::SingleActiveHeavy, 2, true, 6, true, false),
            ("cuda-48gb", "cuda", SwapPolicy::ConcurrentResident, 12, true, 6, true, false),
            ("cuda-80gb", "cuda", SwapPolicy::ConcurrentResident, 32, true, 6, true, false),
        ];

        for (id, backend, policy, concurrency, caching, expected_count, ocr_heavy, has_heavy) in cases
        {
            let profile = load_hardware_profile(&profile_path(id))
                .unwrap_or_else(|e| panic!("failed to load {id}.yaml: {e}"));
            assert_eq!(profile.profile_id, id);
            assert_eq!(profile.backend, backend);
            assert_eq!(profile.swap_policy, policy);
            assert_eq!(profile.max_concurrency, concurrency);
            assert_eq!(profile.prefix_caching, caching);
            assert_eq!(
                profile.models.len(),
                expected_count,
                "unexpected model count in {id}.yaml"
            );
            assert!(profile.model_for(ModelRole::Planner).is_some());
            assert!(profile.model_for(ModelRole::Coder).is_some());
            assert!(profile.model_for(ModelRole::Vision).is_some());
            let ocr = profile
                .model_for(ModelRole::Ocr)
                .unwrap_or_else(|| panic!("{id}.yaml missing ocr role"));
            assert_eq!(
                ocr.effective_is_heavy(),
                ocr_heavy,
                "unexpected ocr.effective_is_heavy in {id}.yaml"
            );
            assert!(profile.model_for(ModelRole::Fast).is_some());
            assert!(profile.model_for(ModelRole::Embedder).is_some());
            assert_eq!(
                profile.model_for(ModelRole::Heavy).is_some(),
                has_heavy,
                "unexpected heavy role presence in {id}.yaml"
            );
        }

        let metal = load_hardware_profile(&profile_path("metal-24gb")).unwrap();
        let vision = metal.model_for(ModelRole::Vision).unwrap();
        assert!(vision.supports_vision);
        assert!(vision.supports_tools);
        assert_eq!(vision.vram_gb, Some(7.6));
        assert_eq!(vision.context_limit, Some(16384));
        assert_eq!(
            metal.model_for(ModelRole::Ocr).unwrap().model_id,
            "glm-ocr:q8_0"
        );
        assert_eq!(
            metal.model_for(ModelRole::Heavy).unwrap().model_id,
            "gemma4:26b"
        );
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
            matches!(
                id,
                "metal-24gb" | "cuda-8gb" | "cuda-24gb" | "cuda-48gb" | "cuda-80gb"
            ),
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
        assert_eq!(router.loaded_heavy_models(), vec!["qwen3.5:9b"]);

        // Re-select Planner — no swap
        let p_plan_again = router.select(ModelRole::Planner).unwrap();
        assert!(p_plan_again.evicted_model_ids.is_empty());
        assert_eq!(p_plan_again.swap_count, 0);

        // Load Fast again — must NOT evict Planner
        let p_fast_again = router.select(ModelRole::Fast).unwrap();
        assert!(p_fast_again.evicted_model_ids.is_empty());
        assert_eq!(p_fast_again.swap_count, 0);
        assert_eq!(router.loaded_heavy_models(), vec!["qwen3.5:9b"]);

        // Load Coder (shared qwen3.5:9b on metal-24gb) — stays resident with 0 swaps
        let p_coder = router.select(ModelRole::Coder).unwrap();
        assert!(p_coder.evicted_model_ids.is_empty());
        assert_eq!(p_coder.swap_count, 0);
        assert_eq!(router.swap_count(), 0);
        assert_eq!(router.loaded_heavy_models(), vec!["qwen3.5:9b"]);

        // Load Vision (shared qwen3.5:9b on metal-24gb) — still 0 swaps
        let p_vision = router.select(ModelRole::Vision).unwrap();
        assert!(p_vision.evicted_model_ids.is_empty());
        assert_eq!(p_vision.swap_count, 0);
        assert_eq!(router.loaded_heavy_models(), vec!["qwen3.5:9b"]);

        let status = router.status_json();
        assert!(status.contains("\"profile_id\":\"metal-24gb\""));
        assert!(status.contains("\"swap_count\":0"));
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
        assert_eq!(router.loaded_heavy_models().len(), 2);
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

    #[test]
    fn test_balancer_rejects_external_replica_url() {
        let mut pool = ReplicaPool::new(2);
        let err = pool
            .register("ext-1", "https://api.openai.com/v1", ModelRole::Coder)
            .unwrap_err();
        assert!(matches!(err, LcError::SovereigntyViolation(_)));
        assert_eq!(pool.healthy_count(ModelRole::Coder), 0);
    }

    #[test]
    fn test_balancer_sticky_routing_consistency() {
        let mut pool = ReplicaPool::new(2);
        pool.register("r1", "http://127.0.0.1:8001", ModelRole::Coder)
            .unwrap();
        pool.register("r2", "http://127.0.0.1:8002", ModelRole::Coder)
            .unwrap();
        pool.register("r3", "http://127.0.0.1:8003", ModelRole::Coder)
            .unwrap();

        let h1 = fnv1a_hash("session-alpha");
        let h2 = fnv1a_hash("session-alpha");
        assert_eq!(h1, h2);

        let first_id = pool
            .select_sticky(ModelRole::Coder, "session-alpha")
            .unwrap()
            .id
            .clone();
        for _ in 0..5 {
            let next_id = pool
                .select_sticky(ModelRole::Coder, "session-alpha")
                .unwrap()
                .id
                .clone();
            assert_eq!(next_id, first_id);
        }
        let ep = pool
            .select_sticky(ModelRole::Coder, "session-alpha")
            .unwrap();
        assert_eq!(ep.total_requests, 7);
    }

    #[test]
    fn test_balancer_failover_and_recovery() {
        let mut pool = ReplicaPool::new(2);
        pool.register("r1", "http://127.0.0.1:8001", ModelRole::Planner)
            .unwrap();
        pool.register("r2", "http://127.0.0.1:8002", ModelRole::Planner)
            .unwrap();
        assert_eq!(pool.healthy_count(ModelRole::Planner), 2);

        let preferred_id = pool
            .select_sticky(ModelRole::Planner, "sticky-sess-1")
            .unwrap()
            .id
            .clone();
        let fallback_id = if preferred_id == "r1" { "r2" } else { "r1" };

        // First failure is below threshold (2) — still healthy
        pool.record_failure(&preferred_id);
        assert_eq!(pool.healthy_count(ModelRole::Planner), 2);
        assert_eq!(
            pool.select_sticky(ModelRole::Planner, "sticky-sess-1")
                .unwrap()
                .id,
            preferred_id
        );

        // Second failure reaches threshold — marked unhealthy, fails over automatically
        pool.record_failure(&preferred_id);
        assert_eq!(pool.healthy_count(ModelRole::Planner), 1);
        assert_eq!(
            pool.select_sticky(ModelRole::Planner, "sticky-sess-1")
                .unwrap()
                .id,
            fallback_id
        );

        // Recovery restores preferred replica and sticky mapping
        pool.record_success(&preferred_id);
        assert_eq!(pool.healthy_count(ModelRole::Planner), 2);
        assert_eq!(
            pool.select_sticky(ModelRole::Planner, "sticky-sess-1")
                .unwrap()
                .id,
            preferred_id
        );
    }

    #[test]
    fn test_balancer_error_when_no_healthy_replicas() {
        let mut pool = ReplicaPool::new(1);
        assert!(matches!(
            pool.select_sticky(ModelRole::Vision, "s1"),
            Err(LcError::Config(_))
        ));

        pool.register("v1", "http://vllm-vl:8000", ModelRole::Vision)
            .unwrap();
        pool.record_failure("v1");
        assert_eq!(pool.healthy_count(ModelRole::Vision), 0);
        assert!(matches!(
            pool.select_sticky(ModelRole::Vision, "s1"),
            Err(LcError::Config(_))
        ));
    }

    #[test]
    fn test_priority_queue_drains_interactive_before_batch_fifo() {
        let mut queue = PriorityQueue::new();
        assert!(queue.is_empty());
        assert_eq!(queue.len(), 0);
        assert!(queue.pop_next().is_none());

        queue.push(QueuedRequest {
            request_id: "b1".into(),
            session_key: "sb1".into(),
            role: ModelRole::Embedder,
            priority: RequestPriority::Batch,
        });
        queue.push(QueuedRequest {
            request_id: "i1".into(),
            session_key: "si1".into(),
            role: ModelRole::Planner,
            priority: RequestPriority::Interactive,
        });
        queue.push(QueuedRequest {
            request_id: "b2".into(),
            session_key: "sb2".into(),
            role: ModelRole::Fast,
            priority: RequestPriority::Batch,
        });
        queue.push(QueuedRequest {
            request_id: "i2".into(),
            session_key: "si2".into(),
            role: ModelRole::Coder,
            priority: RequestPriority::Interactive,
        });

        assert_eq!(queue.len(), 4);
        assert!(!queue.is_empty());

        let order: Vec<String> = std::iter::from_fn(|| queue.pop_next())
            .map(|r| r.request_id)
            .collect();
        assert_eq!(order, vec!["i1", "i2", "b1", "b2"]);
        assert!(queue.is_empty());
        assert_eq!(queue.len(), 0);
    }
}
