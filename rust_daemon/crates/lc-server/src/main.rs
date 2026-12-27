//! Entrypoint for the LocalCodex sovereign HTTP/1.1 daemon (`lc-server`).

use std::env;
use std::io::Write;
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::process;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use lc_core::{escape_json, format_log_json, TraceContext};
use lc_router::{detect_profile_id, load_hardware_profile, ModelRole};
use lc_server::{effective_num_ctx, ollama_keep_alive, serve_listener, AppState};

fn resolve_profile_path(profile_id: &str) -> PathBuf {
    let filename = format!("{profile_id}.yaml");
    let candidates = [
        PathBuf::from("config/profiles").join(&filename),
        PathBuf::from("../config/profiles").join(&filename),
    ];
    for candidate in &candidates {
        if candidate.exists() {
            return candidate.clone();
        }
    }
    candidates[0].clone()
}

fn main() {
    let startup_ctx = TraceContext::new("startup", "daemon");

    let jwt_secret = match env::var("LC_JWT_SECRET") {
        Ok(val) if !val.trim().is_empty() => val.into_bytes(),
        _ => {
            eprintln!(
                "{}",
                format_log_json(
                    "ERROR",
                    "lc-server",
                    "startup_failed",
                    &startup_ctx,
                    "LC_JWT_SECRET environment variable is required and must not be empty",
                )
            );
            process::exit(1);
        }
    };

    let profile_id = detect_profile_id();
    let profile_path = resolve_profile_path(profile_id);
    let profile = match load_hardware_profile(&profile_path) {
        Ok(p) => p,
        Err(e) => {
            eprintln!(
                "{}",
                format_log_json(
                    "ERROR",
                    "lc-server",
                    "profile_load_failed",
                    &startup_ctx,
                    &format!("failed loading profile '{}': {e}", profile_path.display()),
                )
            );
            process::exit(1);
        }
    };

    let port = env::var("LC_PORT").unwrap_or_else(|_| "8080".to_string());
    let bind_addr = format!("127.0.0.1:{port}");
    let listener = match TcpListener::bind(&bind_addr) {
        Ok(l) => l,
        Err(e) => {
            eprintln!(
                "{}",
                format_log_json(
                    "ERROR",
                    "lc-server",
                    "bind_failed",
                    &startup_ctx,
                    &format!("failed binding to '{bind_addr}': {e}"),
                )
            );
            process::exit(1);
        }
    };

    let memory_gb_display = profile
        .memory_gb
        .map(|m| m.to_string())
        .unwrap_or_else(|| "unknown".to_string());
    let warmup_planner = profile
        .model_for(ModelRole::Planner)
        .or_else(|| profile.model_for(ModelRole::Coder))
        .map(|spec| {
            (
                spec.model_id.clone(),
                effective_num_ctx(spec.context_limit, &profile.profile_id),
            )
        });

    println!(
        "{}",
        format_log_json(
            "INFO",
            "lc-server",
            "startup",
            &startup_ctx,
            &format!(
                "listening on http://{bind_addr} with profile={} backend={} memory_gb={} swap_policy={} os={} arch={}",
                profile.profile_id,
                profile.backend,
                memory_gb_display,
                profile.swap_policy.as_str(),
                env::consts::OS,
                env::consts::ARCH
            ),
        )
    );

    if env::var("LC_DRY_RUN").as_deref() == Ok("0") {
        if let Some((planner_model, warmup_ctx)) = warmup_planner {
            let keep_alive = ollama_keep_alive();
            thread::spawn(move || {
                let ctx = TraceContext::new("startup", "warmup");
                let base_url = env::var("LC_OLLAMA_BASE_URL")
                    .unwrap_or_else(|_| "http://127.0.0.1:11434".to_string());
                let without_scheme = match base_url.strip_prefix("http://") {
                    Some(rest) => rest,
                    None => {
                        eprintln!(
                            "{}",
                            format_log_json(
                                "WARN",
                                "lc-server",
                                "warmup_skipped",
                                &ctx,
                                "LC_OLLAMA_BASE_URL must use loopback http://",
                            )
                        );
                        return;
                    }
                };
                let host_port = without_scheme.split('/').next().unwrap_or("127.0.0.1:11434");
                let host = host_port.split(':').next().unwrap_or("");
                if !matches!(host, "127.0.0.1" | "localhost") {
                    eprintln!(
                        "{}",
                        format_log_json(
                            "WARN",
                            "lc-server",
                            "warmup_blocked",
                            &ctx,
                            &format!("blocked non-loopback Ollama host: {host}"),
                        )
                    );
                    return;
                }
                let payload = format!(
                    "{{\"model\":\"{}\",\"prompt\":\"\",\"stream\":false,\"keep_alive\":\"{}\",\"options\":{{\"num_predict\":0,\"num_ctx\":{warmup_ctx}}}}}",
                    escape_json(&planner_model),
                    escape_json(&keep_alive)
                );
                let req = format!(
                    "POST /api/generate HTTP/1.1\r\nHost: {host_port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
                    payload.len()
                );
                match TcpStream::connect(host_port) {
                    Ok(mut stream) => {
                        let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));
                        let _ = stream.set_read_timeout(Some(Duration::from_secs(60)));
                        if let Err(e) = stream.write_all(req.as_bytes()) {
                            eprintln!(
                                "{}",
                                format_log_json(
                                    "WARN",
                                    "lc-server",
                                    "warmup_failed",
                                    &ctx,
                                    &format!("failed sending warm-up request to Ollama: {e}"),
                                )
                            );
                            return;
                        }
                        let _ = stream.flush();
                        println!(
                            "{}",
                            format_log_json(
                                "INFO",
                                "lc-server",
                                "warmup_dispatched",
                                &ctx,
                                &format!(
                                    "dispatched Ollama warm-up for model={} num_ctx={} keep_alive={}",
                                    planner_model, warmup_ctx, keep_alive
                                ),
                            )
                        );
                    }
                    Err(e) => {
                        eprintln!(
                            "{}",
                            format_log_json(
                                "WARN",
                                "lc-server",
                                "warmup_unreachable",
                                &ctx,
                                &format!("Ollama unreachable at {host_port} during warm-up: {e}"),
                            )
                        );
                    }
                }
            });
        }
    }

    let memory_dir = env::var("LOCALCODEX_MEMORY_DIR")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("data/memory"));
    let audit_path = env::var("LOCALCODEX_AUDIT_PATH")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("data/audit/audit.jsonl"));
    let auth_dir = env::var("LOCALCODEX_AUTH_DIR")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("data/auth"));
    let dev_auth = matches!(
        env::var("LC_DEV_AUTH").as_deref(),
        Ok("1") | Ok("true") | Ok("TRUE") | Ok("yes") | Ok("YES")
    );

    let mut app_state = match AppState::with_stage1_storage(
        profile,
        jwt_secret,
        memory_dir.clone(),
        audit_path.clone(),
        auth_dir.clone(),
        dev_auth,
    ) {
        Ok(s) => s,
        Err(e) => {
            eprintln!(
                "{}",
                format_log_json(
                    "ERROR",
                    "lc-server",
                    "storage_init_failed",
                    &startup_ctx,
                    &format!(
                        "fail-closed startup error (audit='{}', auth='{}'): {e}",
                        audit_path.display(),
                        auth_dir.display()
                    ),
                )
            );
            process::exit(1);
        }
    };

    if app_state.user_store.is_empty() {
        if let Ok(admin_pw) = env::var("LC_ADMIN_PASSWORD") {
            if !admin_pw.is_empty() {
                let admin_user = env::var("LC_ADMIN_USER")
                    .ok()
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| "admin".to_string());
                let now_s = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_secs())
                    .unwrap_or(0);
                if let Err(e) = app_state.user_store.upsert_user(
                    &admin_user,
                    lc_policy::Role::Admin,
                    &admin_pw,
                    now_s,
                ) {
                    eprintln!(
                        "{}",
                        format_log_json(
                            "ERROR",
                            "lc-server",
                            "admin_bootstrap_failed",
                            &startup_ctx,
                            &format!("failed bootstrapping admin user: {e}"),
                        )
                    );
                    process::exit(1);
                }
                println!(
                    "{}",
                    format_log_json(
                        "INFO",
                        "lc-server",
                        "admin_bootstrapped",
                        &startup_ctx,
                        &format!("bootstrapped initial admin user '{admin_user}'"),
                    )
                );
            }
        }
    }

    if let Some(ws_path) = lc_server::workspace::load_persisted_workspace() {
        println!(
            "{}",
            format_log_json(
                "INFO",
                "lc-server",
                "workspace_restored",
                &startup_ctx,
                &format!("restored persisted workspace={}", ws_path.display()),
            )
        );
        app_state.workspace_root = Some(ws_path);
    }

    println!(
        "{}",
        format_log_json(
            "INFO",
            "lc-server",
            "storage_loaded",
            &startup_ctx,
            &format!(
                "auth_mode={} users={} audit_events={} conversations={} facts={}",
                if dev_auth { "dev_auth" } else { "password_enforced" },
                app_state.user_store.len(),
                app_state.audit.records().len(),
                app_state.conversations.len(),
                app_state.memory_facts.len()
            ),
        )
    );

    let state = Arc::new(Mutex::new(app_state));
    if let Err(e) = serve_listener(listener, state, None) {
        eprintln!(
            "{}",
            format_log_json(
                "ERROR",
                "lc-server",
                "serve_error",
                &startup_ctx,
                &e.to_string(),
            )
        );
        process::exit(1);
    }
}
