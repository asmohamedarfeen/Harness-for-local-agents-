# Implementation Plan: Stage 6 (Model Optimizer, Load Balancer & Release `v1.0.0`)

> **Date:** 2026-12-25 · **Target Branch:** `feat/stage-6-optimizer-lb` (off `feat/stage-5-web-ui` / `v0.6.0`)  
> **Version Target:** `0.6.0` → `1.0.0` *(MVP complete — full air-gapped PS 26117 workbench)*  
> **Roadmap Ref:** [docs/stages.md](../stages.md) · [ARCHITECTURE.md](../../ARCHITECTURE.md)

---

## 1. Goal & Non-Goals

### Goal
Complete the final MVP stage with:
1. **`lc-router::balancer`** — Multi-replica local inference pool balancer with:
   - **Sticky-session prefix-cache routing** (FNV-1a hash of `session_id` / `task_id` to maximize vLLM Automatic Prefix Caching hit rates).
   - **Health tracking & automatic failover** (circuit-opens unhealthy replica after consecutive failures, cools down, routes to healthy peer).
   - **Priority request queue** (`Interactive` engineer chat vs `Batch` background OCR/indexing).
   - **Zero-egress guard** on every replica URL (`lc_sovereignty::validate_local_url`).
2. **Air-Gapped Deployment Assets (`deploy/`):**
   - `deploy/compose/compose.yml` (`internal: true` network, zero internet egress)
   - `deploy/compose/compose.mac-metal.yml` (MacBook M4 Pro native Ollama bridge)
   - `deploy/compose/compose.linux-cuda.yml` (NVIDIA CUDA vLLM V1 + GPU OCR profiles)
   - `deploy/scripts/backup_local.sh` (local backup + SHA-256 manifest, zero network calls)
3. **Final MVP Verification & `v1.0.0` Tag** (all Rust + Python + Frontend + Sovereignty tests green).

### Non-Goals
- No cloud fallback, no Kubernetes manifests, no `.pptx` / LDAP / Redis (**Phase 2**).

---

## 2. Parallel Subagent Allocation
- **Slice 1 (`lc-router::balancer`):** `rust_daemon/crates/lc-router/src/balancer.rs` + exports in `lib.rs` + unit tests (sticky APC routing, failover, recovery, priority queue, external replica URL rejection).
- **Slice 2 (`deploy/`):** `deploy/compose/{compose.yml,compose.mac-metal.yml,compose.linux-cuda.yml}` + `deploy/scripts/backup_local.sh` (strictly offline/internal, zero hardcoded secrets).
- **Parent Integration:** Update `docs/STRUCTURE.md`, `docs/stages.md`, `VERSION` (`1.0.0`), `CHANGELOG.md`, `docs/VERSION_LEDGER.md`, full verification, tag **`v1.0.0`**.

---

## 3. Version & Rollback Plan
- **Branch:** `feat/stage-6-optimizer-lb` (off `v0.6.0`)
- **Version Bump:** `0.6.0` → `1.0.0`
- **Tag:** `git tag -a v1.0.0 -m "release(v1.0.0): LocalCodex MVP complete (Stages 0-6, air-gapped)"`
- **Safe Rollback:** `git checkout v0.6.0`
