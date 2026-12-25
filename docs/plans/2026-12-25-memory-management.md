# Plan: Full-Stack Sovereign Memory Management (`v2.4.0`)

- **Date:** 2026-12-25
- **Branch:** `feature/memory-management` (base: `feature/ui-update` at `01776b0`)
- **Version Bump:** `2.3.0` → `2.4.0` (`minor`)

## Goal & Non-Goals
- **Goal:** Deliver durable, restart-safe, zero-egress memory management across Rust (`lc-server` + `lc-agent::compactor`) and React (`WorkbenchPage`, `MemoryDrawer`, `RunTracePanel`): persistent conversations on disk, cross-session pinned facts injected into prompts, real 3-tier context compaction (55%/70%/82%), Agent Mode multi-turn continuity, and a clean Memory/History/Budget UI.
- **Non-Goals:** No third-party crates or npm packages, no cloud/external sync, no changes to `backend/rag/` or unrelated UI pages.

## Exact Disjoint 3-Agent Swarm (Medium Effort)
| Agent | Owned Files |
| :--- | :--- |
| Agent 1 — Rust Memory Engine & API | `rust_daemon/crates/lc-server/src/memory.rs` (new), `lib.rs`, `routes.rs`, `agent.rs`, `main.rs` |
| Agent 2 — Frontend API & Memory Drawer | `frontend/src/types/api.ts`, `frontend/src/types/trace.ts`, `frontend/src/services/api.ts`, `frontend/src/components/MemoryDrawer.tsx` (new) |
| Agent 3 — Workbench & Trace Integration | `frontend/src/pages/WorkbenchPage.tsx`, `frontend/src/components/RunTracePanel.tsx` |

## Verification & Rollback
- `cargo test --workspace` (including new `memory.rs` unit tests + existing server/agent/router tests)
- `cargo build --bin lc-server`
- `npm --prefix frontend run build` (`tsc -b && vite build`)
- `python scripts/verify_no_secrets.py` & source-only `verify_no_egress.py`
- Restart `lc-server.exe` with new build, verify live persistence across reload/restart in browser!
- Rollback: `git checkout feature/ui-update`
