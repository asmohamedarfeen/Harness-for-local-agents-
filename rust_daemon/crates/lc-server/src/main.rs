//! Entrypoint for the LocalCodex sovereign HTTP/1.1 daemon (`lc-server`).

use std::env;
use std::net::TcpListener;
use std::path::PathBuf;
use std::process;
use std::sync::{Arc, Mutex};

use lc_core::{format_log_json, TraceContext};
use lc_router::{detect_profile_id, load_hardware_profile};
use lc_server::{serve_listener, AppState};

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

    println!(
        "{}",
        format_log_json(
            "INFO",
            "lc-server",
            "startup",
            &startup_ctx,
            &format!(
                "listening on http://{bind_addr} with profile={} backend={} swap_policy={}",
                profile.profile_id,
                profile.backend,
                profile.swap_policy.as_str()
            ),
        )
    );

    let memory_dir = env::var("LOCALCODEX_MEMORY_DIR")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("data/memory"));
    let app_state = AppState::with_memory_dir(profile, jwt_secret, memory_dir.clone());

    println!(
        "{}",
        format_log_json(
            "INFO",
            "lc-server",
            "memory_loaded",
            &startup_ctx,
            &format!(
                "loaded {} conversation(s) and {} pinned fact(s) from '{}'",
                app_state.conversations.len(),
                app_state.memory_facts.len(),
                memory_dir.display()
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
