# Plan: Windows & macOS Optimization (`v1.1.0`)

- **Date:** 2026-12-25
- **Branch:** `feature/win-mac-optimization`
- **Target Version:** `1.1.0` (minor bump from `1.0.0`)
- **Rollback Point:** `main` at `b81e8a9`

## Goal
Make LocalCodex run cleanly, fast, and safely out of the box on both **Windows 11 (native PowerShell + NVIDIA CUDA / CPU fallback via Ollama)** and **macOS Apple Silicon (Metal 24 GB via native Ollama)**, supporting both native local and Docker Compose modes with strict zero-egress sovereignty.

## Non-Goals
- No frontend UI changes
- No external cloud/CDN/telemetry dependencies
- No modifications to uncommitted `README.md`

## Locked Decisions
1. Cover all core layers: Rust daemon, Python backend, hardware profiles, and deploy/launch scripts.
2. Support Windows 11 native (PowerShell) + NVIDIA CUDA / CPU fallback via Ollama, and macOS Apple Silicon (Metal 24 GB) via native Ollama.
3. Support both native local (`Ollama` + `lc-server`/`lc-cli`) and Docker Compose profiles.
4. Minor release `1.1.0` on `feature/win-mac-optimization`.
5. Leave uncommitted `README.md` untouched and unstaged.

## Parallel Subagent Slices

### Slice A — Profiles & Cross-Platform Deploy Scripts (`low` effort)
- `config/profiles/win-cuda-ollama.yaml`
- `config/profiles/win-cpu-ollama.yaml`
- `deploy/compose/compose.win-ollama.yml`
- `deploy/scripts/backup_local.ps1`
- `deploy/scripts/start_local.ps1`
- `deploy/scripts/start_local.sh`

### Slice B — Rust Daemon OS Detection & Policy Hardening (`medium` effort)
- `rust_daemon/crates/lc-router/src/profile.rs`
- `rust_daemon/crates/lc-policy/src/lib.rs`

### Slice C — Python Backend Cross-Platform Config & Tests (`medium` effort)
- `backend/core/config.py`
- `testing/backend/unit/test_win_mac_profiles.py`

## Verification Plan
- `cargo test` in `rust_daemon/`
- `python -m unittest discover -s testing/backend/unit`
- `python scripts/verify_no_secrets.py`
- `python scripts/verify_no_egress.py`
- Verify `git status` shows `README.md` unstaged/untouched
