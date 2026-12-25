//! Sovereign HTTP/1.1 + SSE daemon server (`lc-server`).
//!
//! Built strictly on Rust `std` and local workspace crates with zero external dependencies.

pub mod agent;
pub mod auth;
pub mod routes;

use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::net::TcpListener;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::thread;

use lc_audit::AuditChain;
use lc_core::LcError;
use lc_router::{HardwareProfile, ModelRouter};
use lc_sovereignty::EgressCounter;

pub use agent::{handle_agent_run, parse_tool_call, ParsedToolCall};
pub use auth::{
    base64url_decode, base64url_encode, constant_time_eq, extract_json_bool, extract_json_string,
    extract_json_u64, hmac_sha256, issue_jwt, role_from_str, role_to_str, verify_jwt, JwtClaims,
};
pub use routes::{
    format_iso8601_utc, handle_stream_chat, parse_http_request, route_request, HttpRequest,
    HttpResponse, TaskRecord,
};

/// Single turn stored in an in-memory multi-turn conversation.
#[derive(Debug, Clone)]
pub struct ChatMessage {
    pub role: String,
    pub content: String,
}

/// Shared runtime state held by the sovereign HTTP daemon.
#[derive(Debug)]
pub struct AppState {
    pub router: ModelRouter,
    pub audit: AuditChain,
    pub egress: EgressCounter,
    pub jwt_secret: Vec<u8>,
    pub tasks: Vec<TaskRecord>,
    pub conversations: HashMap<String, Vec<ChatMessage>>,
    pub cancelled_tasks: HashSet<String>,
    pub undo_paths: HashMap<String, Vec<PathBuf>>,
    pub next_task_seq: u64,
}

impl AppState {
    /// Creates a new [`AppState`] initialized with `profile` and `jwt_secret`.
    pub fn new(profile: HardwareProfile, jwt_secret: Vec<u8>) -> Self {
        Self {
            router: ModelRouter::new(profile),
            audit: AuditChain::new(),
            egress: EgressCounter::new(),
            jwt_secret,
            tasks: Vec::new(),
            conversations: HashMap::new(),
            cancelled_tasks: HashSet::new(),
            undo_paths: HashMap::new(),
            next_task_seq: 1,
        }
    }
}

/// Accepts and serves HTTP/1.1 connections on `listener`.
///
/// When `max_connections` is `Some(n)`, stops cleanly after handling `n` connections.
/// When `None`, runs indefinitely (handling streaming requests concurrently so cancel works).
pub fn serve_listener(
    listener: TcpListener,
    state: Arc<Mutex<AppState>>,
    max_connections: Option<usize>,
) -> Result<(), LcError> {
    let mut handled: usize = 0;

    for incoming in listener.incoming() {
        let mut stream = incoming
            .map_err(|e| LcError::Io(format!("failed accepting connection: {e}")))?;

        if max_connections.is_none() {
            let state_clone = Arc::clone(&state);
            thread::spawn(move || {
                match parse_http_request(&mut stream) {
                    Ok(Some(req)) if req.method == "POST" && req.path == "/api/chat/stream" => {
                        handle_stream_chat(&state_clone, &req, &mut stream);
                    }
                    Ok(Some(req)) if req.method == "POST" && req.path == "/api/agent/run" => {
                        handle_agent_run(&state_clone, &req, &mut stream);
                    }
                    Ok(Some(req)) => {
                        let response = route_request(&state_clone, &req);
                        let _ = stream.write_all(&response.to_http_bytes());
                        let _ = stream.flush();
                    }
                    Ok(None) => {}
                    Err(e) => {
                        let response = HttpResponse::error_json(400, &e.to_string());
                        let _ = stream.write_all(&response.to_http_bytes());
                        let _ = stream.flush();
                    }
                }
            });
            continue;
        }

        let response = match parse_http_request(&mut stream) {
            Ok(Some(req)) if req.method == "POST" && req.path == "/api/chat/stream" => {
                handle_stream_chat(&state, &req, &mut stream);
                handled += 1;
                if let Some(limit) = max_connections {
                    if handled >= limit {
                        break;
                    }
                }
                continue;
            }
            Ok(Some(req)) if req.method == "POST" && req.path == "/api/agent/run" => {
                handle_agent_run(&state, &req, &mut stream);
                handled += 1;
                if let Some(limit) = max_connections {
                    if handled >= limit {
                        break;
                    }
                }
                continue;
            }
            Ok(Some(req)) => route_request(&state, &req),
            Ok(None) => {
                handled += 1;
                if let Some(limit) = max_connections {
                    if handled >= limit {
                        break;
                    }
                }
                continue;
            }
            Err(e) => HttpResponse::error_json(400, &e.to_string()),
        };

        let _ = stream.write_all(&response.to_http_bytes());
        let _ = stream.flush();

        handled += 1;
        if let Some(limit) = max_connections {
            if handled >= limit {
                break;
            }
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use lc_policy::Role;
    use lc_router::load_hardware_profile;
    use std::io::Read;
    use std::net::TcpStream;
    use std::path::PathBuf;
    use std::thread;

    const TEST_JWT_SECRET: &[u8] = b"ephemeral-unit-test-signing-key";

    fn metal_profile() -> HardwareProfile {
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../../config/profiles/metal-24gb.yaml");
        load_hardware_profile(&path).expect("metal-24gb profile should load")
    }

    fn send_http(
        addr: std::net::SocketAddr,
        method: &str,
        path: &str,
        bearer: Option<&str>,
        body: &str,
    ) -> (u16, String) {
        let mut stream = TcpStream::connect(addr).expect("connect to test server");
        let auth_header = match bearer {
            Some(tok) => format!("Authorization: Bearer {tok}\r\n"),
            None => String::new(),
        };
        let req = format!(
            "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: {}\r\n{auth_header}Connection: close\r\n\r\n{body}",
            body.len()
        );
        stream.write_all(req.as_bytes()).expect("write request");
        stream.flush().expect("flush request");

        let mut raw = String::new();
        stream.read_to_string(&mut raw).expect("read response");
        let (head, resp_body) = raw.split_once("\r\n\r\n").expect("split HTTP response");
        let status_line = head.lines().next().expect("status line");
        let status: u16 = status_line
            .split_whitespace()
            .nth(1)
            .expect("status code token")
            .parse()
            .expect("numeric status code");
        (status, resp_body.to_string())
    }

    #[test]
    fn test_jwt_issue_verify_and_rejections() {
        let claims = JwtClaims {
            sub: "alice".into(),
            role: Role::Admin,
            exp_unix_s: 2_000_000_000,
        };
        let token = issue_jwt(&claims, TEST_JWT_SECRET).expect("issue valid jwt");
        let verified = verify_jwt(&token, TEST_JWT_SECRET, 1_999_999_000).expect("verify ok");
        assert_eq!(verified, claims);

        // Empty secret rejected.
        assert!(matches!(
            issue_jwt(&claims, b""),
            Err(LcError::InvalidInput(_))
        ));

        // Wrong secret rejected.
        assert!(matches!(
            verify_jwt(&token, b"wrong-key", 1_999_999_000),
            Err(LcError::PolicyDenied(_))
        ));

        // Expired token rejected.
        assert!(matches!(
            verify_jwt(&token, TEST_JWT_SECRET, 2_000_000_000),
            Err(LcError::PolicyDenied(_))
        ));

        // Tampered payload rejected.
        let mut parts = token.split('.');
        let h = parts.next().expect("header");
        let _p = parts.next().expect("payload");
        let s = parts.next().expect("sig");
        let forged_payload = base64url_encode(b"{\"sub\":\"mallory\",\"role\":\"admin\",\"exp\":2000000000}");
        let tampered = format!("{h}.{forged_payload}.{s}");
        assert!(matches!(
            verify_jwt(&tampered, TEST_JWT_SECRET, 1_999_999_000),
            Err(LcError::PolicyDenied(_))
        ));
    }

    #[test]
    fn test_end_to_end_http_server_routes_and_rbac() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind ephemeral port");
        let addr = listener.local_addr().expect("local addr");
        let state = Arc::new(Mutex::new(AppState::new(
            metal_profile(),
            TEST_JWT_SECRET.to_vec(),
        )));
        let server_state = Arc::clone(&state);

        // Total requests in this test: 13
        let handle = thread::spawn(move || {
            serve_listener(listener, server_state, Some(13)).expect("serve loop");
        });

        // 1. Health check
        let (st, body) = send_http(addr, "GET", "/api/health", None, "");
        assert_eq!(st, 200);
        assert!(body.contains("\"status\":\"ok\""));
        assert!(body.contains("\"profile_id\":\"metal-24gb\""));
        assert!(body.contains("\"external_calls\":0"));

        // 2. Login admin, engineer, reviewer
        let (st, admin_body) = send_http(
            addr,
            "POST",
            "/api/auth/login",
            None,
            "{\"username\":\"a\",\"role\":\"admin\"}",
        );
        assert_eq!(st, 200);
        let admin_tok = extract_json_string(&admin_body, "token").expect("admin token");

        let (st, eng_body) = send_http(
            addr,
            "POST",
            "/api/auth/login",
            None,
            "{\"username\":\"e\",\"role\":\"engineer\"}",
        );
        assert_eq!(st, 200);
        let eng_tok = extract_json_string(&eng_body, "token").expect("eng token");

        let (st, rev_body) = send_http(
            addr,
            "POST",
            "/api/auth/login",
            None,
            "{\"username\":\"r\",\"role\":\"reviewer\"}",
        );
        assert_eq!(st, 200);
        let rev_tok = extract_json_string(&rev_body, "token").expect("rev token");

        // 5. Invalid role rejected
        let (st, _) = send_http(
            addr,
            "POST",
            "/api/auth/login",
            None,
            "{\"username\":\"x\",\"role\":\"superuser\"}",
        );
        assert_eq!(st, 400);

        // 6. Coding prompt -> coder model (swap_count = 0)
        let (st, t1_body) = send_http(
            addr,
            "POST",
            "/api/tasks",
            Some(&eng_tok),
            "{\"prompt\":\"Write a python script to debug xlsx formula\"}",
        );
        assert_eq!(st, 201);
        assert_eq!(extract_json_string(&t1_body, "role").as_deref(), Some("coder"));
        assert_eq!(extract_json_u64(&t1_body, "swap_count"), Some(0));
        let task1_id = extract_json_string(&t1_body, "task_id").expect("task1 id");

        // 7. Planning prompt -> planner model (swap_count = 1 on metal-24gb)
        let (st, t2_body) = send_http(
            addr,
            "POST",
            "/api/tasks",
            Some(&eng_tok),
            "{\"prompt\":\"Draft an SOP safety checklist for pump maintenance\"}",
        );
        assert_eq!(st, 201);
        assert_eq!(extract_json_string(&t2_body, "role").as_deref(), Some("planner"));
        assert_eq!(extract_json_u64(&t2_body, "swap_count"), Some(1));

        // 8. Approve task 1
        let (st, app_body) = send_http(
            addr,
            "POST",
            &format!("/api/tasks/{task1_id}/approve"),
            Some(&eng_tok),
            "{\"approved\":true}",
        );
        assert_eq!(st, 200);
        assert_eq!(
            extract_json_string(&app_body, "state").as_deref(),
            Some("EXECUTING")
        );

        // 9. SSE events for task 1
        let (st, sse_body) = send_http(
            addr,
            "GET",
            &format!("/api/tasks/{task1_id}/events"),
            Some(&eng_tok),
            "",
        );
        assert_eq!(st, 200);
        assert!(sse_body.contains("data: "));
        assert!(sse_body.contains("\"event\":\"model_selected\""));
        assert!(sse_body.contains("\"event\":\"egress_snapshot\""));
        assert!(sse_body.contains("\"external_calls\":0"));

        // 10. Audit RBAC: unauthenticated -> 401
        let (st, _) = send_http(addr, "GET", "/api/audit/events", None, "");
        assert_eq!(st, 401);

        // 11. Audit RBAC: engineer -> 403
        let (st, _) = send_http(addr, "GET", "/api/audit/events", Some(&eng_tok), "");
        assert_eq!(st, 403);

        // 12. Audit RBAC: admin -> 200 valid:true
        let (st, audit_admin) = send_http(addr, "GET", "/api/audit/events", Some(&admin_tok), "");
        assert_eq!(st, 200);
        assert!(audit_admin.contains("\"valid\":true"));

        // 13. Network status -> zero_egress:true (also check reviewer via direct route call)
        let (st, net_body) = send_http(addr, "GET", "/api/network/status", None, "");
        assert_eq!(st, 200);
        assert!(net_body.contains("\"external_calls\":0"));
        assert!(net_body.contains("\"zero_egress\":true"));

        handle.join().expect("server thread join");

        // Verify reviewer also receives 200 valid:true on audit endpoint.
        let rev_req = HttpRequest {
            method: "GET".into(),
            path: "/api/audit/events".into(),
            query: String::new(),
            headers: vec![("Authorization".into(), format!("Bearer {rev_tok}"))],
            body: String::new(),
        };
        let rev_resp = route_request(&state, &rev_req);
        assert_eq!(rev_resp.status, 200);
        assert!(rev_resp.body.contains("\"valid\":true"));
    }

    #[test]
    fn test_artifacts_traversal_and_cancel() {
        let state = Arc::new(Mutex::new(AppState::new(
            metal_profile(),
            TEST_JWT_SECRET.to_vec(),
        )));
        let now_s = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs();
        let tok = issue_jwt(
            &JwtClaims {
                sub: "alice".into(),
                role: Role::Admin,
                exp_unix_s: now_s + 3600,
            },
            TEST_JWT_SECRET,
        )
        .expect("issue jwt");

        // Traversal rejected with 403.
        let bad = HttpRequest {
            method: "GET".into(),
            path: "/api/artifacts/download".into(),
            query: "path=../../etc/passwd".into(),
            headers: vec![("Authorization".into(), format!("Bearer {tok}"))],
            body: String::new(),
        };
        assert_eq!(route_request(&state, &bad).status, 403);

        // Cancel records task id.
        let cancel = HttpRequest {
            method: "POST".into(),
            path: "/api/tasks/task-99/cancel".into(),
            query: String::new(),
            headers: vec![("Authorization".into(), format!("Bearer {tok}"))],
            body: String::new(),
        };
        let resp = route_request(&state, &cancel);
        assert_eq!(resp.status, 200);
        assert!(resp.body.contains("\"cancelled\":true"));
    }

    #[test]
    fn test_compliance_report_rbac_and_seal() {
        let state = Arc::new(Mutex::new(AppState::new(
            metal_profile(),
            TEST_JWT_SECRET.to_vec(),
        )));
        let now_s = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs();
        let eng_tok = issue_jwt(
            &JwtClaims {
                sub: "bob".into(),
                role: Role::Engineer,
                exp_unix_s: now_s + 3600,
            },
            TEST_JWT_SECRET,
        )
        .unwrap();
        let adm_tok = issue_jwt(
            &JwtClaims {
                sub: "alice".into(),
                role: Role::Admin,
                exp_unix_s: now_s + 3600,
            },
            TEST_JWT_SECRET,
        )
        .unwrap();

        // Unauthenticated -> 401
        let unauth = HttpRequest {
            method: "GET".into(),
            path: "/api/compliance/report".into(),
            query: String::new(),
            headers: vec![],
            body: String::new(),
        };
        assert_eq!(route_request(&state, &unauth).status, 401);

        // Engineer -> 403
        let eng = HttpRequest {
            method: "GET".into(),
            path: "/api/compliance/report".into(),
            query: String::new(),
            headers: vec![("Authorization".into(), format!("Bearer {eng_tok}"))],
            body: String::new(),
        };
        assert_eq!(route_request(&state, &eng).status, 403);

        // Admin -> 200 with zero_egress & report_sha256
        let adm = HttpRequest {
            method: "GET".into(),
            path: "/api/compliance/report".into(),
            query: String::new(),
            headers: vec![("Authorization".into(), format!("Bearer {adm_tok}"))],
            body: String::new(),
        };
        let resp = route_request(&state, &adm);
        assert_eq!(resp.status, 200);
        assert!(resp.body.contains("\"zero_egress\":true"));
        assert!(resp.body.contains("\"report_sha256\""));
    }

    #[test]
    fn test_worker_rpc_bridge_and_rbac() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind ephemeral port");
        let addr = listener.local_addr().expect("local addr");
        let state = Arc::new(Mutex::new(AppState::new(
            metal_profile(),
            TEST_JWT_SECRET.to_vec(),
        )));
        let server_state = Arc::clone(&state);

        // Total requests in this test: 6
        let handle = thread::spawn(move || {
            serve_listener(listener, server_state, Some(6)).expect("serve loop");
        });

        // 1. Login engineer
        let (st, eng_body) = send_http(
            addr,
            "POST",
            "/api/auth/login",
            None,
            "{\"username\":\"eng\",\"role\":\"engineer\"}",
        );
        assert_eq!(st, 200);
        let eng_tok = extract_json_string(&eng_body, "token").expect("eng token");

        // 2. Login reviewer
        let (st, rev_body) = send_http(
            addr,
            "POST",
            "/api/auth/login",
            None,
            "{\"username\":\"rev\",\"role\":\"reviewer\"}",
        );
        assert_eq!(st, 200);
        let rev_tok = extract_json_string(&rev_body, "token").expect("rev token");

        // 3. Unauthenticated -> 401
        let (st, _) = send_http(
            addr,
            "POST",
            "/api/workers/run",
            None,
            "{\"trace_id\":\"t1\",\"task_id\":\"k1\",\"worker\":\"ocr\",\"action\":\"plan_pid_tiles\",\"args\":{\"image_width\":2048,\"image_height\":1024}}",
        );
        assert_eq!(st, 401);

        // 4. Reviewer -> 403
        let (st, _) = send_http(
            addr,
            "POST",
            "/api/workers/run",
            Some(&rev_tok),
            "{\"trace_id\":\"t2\",\"task_id\":\"k2\",\"worker\":\"ocr\",\"action\":\"plan_pid_tiles\",\"args\":{\"image_width\":2048,\"image_height\":1024}}",
        );
        assert_eq!(st, 403);

        // 5. Invalid worker -> 400
        let (st, _) = send_http(
            addr,
            "POST",
            "/api/workers/run",
            Some(&eng_tok),
            "{\"trace_id\":\"t3\",\"task_id\":\"k3\",\"worker\":\"bogus\",\"action\":\"noop\",\"args\":{}}",
        );
        assert_eq!(st, 400);

        // 6. Engineer OCR plan_pid_tiles -> 200 ok
        let (st, resp_body) = send_http(
            addr,
            "POST",
            "/api/workers/run",
            Some(&eng_tok),
            "{\"trace_id\":\"tr-bridge-1\",\"task_id\":\"task-bridge-1\",\"worker\":\"ocr\",\"action\":\"plan_pid_tiles\",\"args\":{\"image_width\":2048,\"image_height\":1536,\"tile_size\":1024,\"overlap_ratio\":0.15}}",
        );
        assert_eq!(st, 200, "unexpected worker response: {resp_body}");
        assert_eq!(
            extract_json_string(&resp_body, "status").as_deref(),
            Some("ok")
        );
        assert!(resp_body.contains("\"qa_verified\":true"));
        assert!(resp_body.contains("\"tiles\""));

        handle.join().expect("server thread join");

        // Confirm audit event recorded and chain valid.
        let guard = state.lock().expect("lock state");
        assert!(guard.audit.verify_all().is_ok());
        assert!(guard
            .audit
            .records()
            .iter()
            .any(|rec| rec.event_type == "worker_dispatched"));
    }
}
