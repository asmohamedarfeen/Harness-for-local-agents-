# Implementation Plan: Stage 2 (Rust R2 — Manager Daemon, VRAM-Aware Model Router & Agent Loop)

> **Date:** 2026-12-25 · **Target Branch:** `feat/stage-2-daemon-router-agent` (off `feat/stage-0-1-contracts-and-rust-r1` / `v0.2.0`)  
> **Version Target:** `0.2.0` → `0.3.0` *(minor milestone: runnable local daemon + model auto-selection + agent loop)*  
> **Roadmap Ref:** [docs/stages.md](../stages.md) · [docs/architecture/rust_new.md](../architecture/rust_new.md) · [ARCHITECTURE.md](../../ARCHITECTURE.md)  
> **Prerequisite Passed:** Stage 0 (`contracts/` schemas) + Stage 1 (`lc-core`, `lc-sovereignty`, `lc-audit`, `lc-policy`, `28/28` tests green, tagged `v0.2.0`)

---

## 1. Goal & Non-Goals

### Goal
Build **Stage 2 (Rust R2)** so `LocalCodex` becomes a **real, runnable, air-gapped local daemon** (`lc-server`) with:
1. **`lc-router`:** Hardware auto-detect + YAML profile loading (`metal-24gb`, `cuda-24gb`, `cuda-48gb`, `cuda-80gb`) + **automatic task→role model selection** (`planner`, `coder`, `vision`, `fast`, `embedder`) + **`single_active_heavy` swap lock** (24 GB safety) + **`concurrent_resident`** mode (48–80 GB CUDA) + local-only `/v1/chat/completions` client (Ollama Metal / vLLM V1 CUDA).
2. **`lc-agent`:** Thin **Agent Loop** (max turns `20`, 3x repeated-error circuit breaker, static-first prefix caching) + outer **Harness Loop** (deny-first `lc-policy` gate, parallel-read / serial-write scheduler, lazy tool catalog, 3-tier local context compaction).
3. **`lc-server`:** Runnable local HTTP + streaming (`stream-json` over SSE / WebSocket) daemon exposing `/api/health`, `/api/auth/login`, `/api/models`, `/api/tasks`, `/api/audit/events`, and `/api/network/status`, emitting live `egress_snapshot` (`external_calls == 0`) events conforming to `contracts/events/stream_event.schema.json`.

### Non-Goals
- **No** CLI binary yet (`lc-cli` is **Stage 3**).
- **No** Python specialist workers yet (`ocr`, `rag`, `sandbox`, `deliverables` are **Stage 4**).
- **No** React Web UI yet (`frontend/` is **Stage 5**).
- **No** multi-replica vLLM load balancer / APC sticky routing yet (**Stage 6**).
- **No** external cloud LLM fallback, telemetry, or internet calls at runtime.

---

## 2. Key Architectural Choice to Confirm Before Execution

> [!IMPORTANT]
> **HTTP / Async Stack Decision (affects air-gapped offline builds):**
> - **Option A — `axum` + `tokio` + `serde` + `reqwest` (Recommended for long-term prod):** Industry-standard async Rust server with native WebSocket support, matching `rust_new.md`. Requires **one online `cargo vendor`** step before air-gapping (commit `rust_daemon/vendor/` or build cache).
> - **Option B — Pure Rust `std` HTTP/1.1 + SSE Server (Zero external crates):** Compiles 100% offline immediately in <1s (`TcpListener` + thread pool + SSE `text/event-stream`), zero vendored crate bloat, clean upgrade path to `axum` later. Slightly more boilerplate for WebSocket upgrades.
>
> **Recommendation:** Confirm **Option A** (if you want production `axum`/`tokio` + WebSocket now and are okay running `cargo vendor` once) or **Option B** (if you want zero external crates through Stage 2/3 and instant offline builds).

---

## 3. Exact Crates & Files Impacted

```text
rust_daemon/
├── Cargo.toml                          # Add lc-router, lc-agent, lc-server to workspace members
└── crates/
    ├── lc-router/
    │   ├── Cargo.toml
    │   └── src/
    │       ├── lib.rs                  # Public exports & RouterError helpers
    │       ├── profile.rs              # Full parser for config/profiles/*.yaml (models, roles, vram_gb, supports_tools, grammar)
    │       ├── classifier.rs           # Deterministic task -> ModelRole classifier (vision / coder / planner / fast / embedder)
    │       ├── scheduler.rs            # VRAM swap lock (single_active_heavy vs concurrent_resident) + swap counter
    │       └── client.rs               # Local-only /v1/chat/completions adapter (Ollama Metal & vLLM CUDA) + JSON tool fallback
    ├── lc-agent/
    │   ├── Cargo.toml
    │   └── src/
    │       ├── lib.rs                  # Public exports
    │       ├── state.rs                # Task state machine (CREATED -> PLANNING -> EXECUTING -> VERIFYING -> COMPLETED/FAILED)
    │       ├── compactor.rs            # 3-tier local compactor (55% prune, 70% tail keep, 82% local summary)
    │       ├── tools.rs                # 6 eager core tool defs + lazy MCP catalog index + read-safe/mutating classifier
    │       └── loop_engine.rs          # Agent Loop + Harness Loop (lc-policy gate, 20-turn cap, 3x error circuit breaker)
    └── lc-server/
        ├── Cargo.toml
        └── src/
            ├── main.rs                 # Runnable daemon binary (binds strictly 127.0.0.1:<PORT>)
            ├── lib.rs                  # AppState wiring (router, audit chain, egress counter, task store)
            ├── auth.rs                 # Local RBAC token verification (admin / engineer / reviewer) + env-configured secret
            └── routes.rs               # /api/health, /api/auth/login, /api/models, /api/tasks, /api/audit/events, /api/network/status
```

Additional updates:
- `docs/STRUCTURE.md` — add `lc-router`, `lc-agent`, `lc-server`.
- `docs/stages.md` — mark Stage 2 complete after verification.
- `VERSION` (`0.2.0` → `0.3.0`), `CHANGELOG.md`, `docs/VERSION_LEDGER.md`.
- `testing/contracts/test_contract_schemas.py` — verify emitted `lc-server` sample events match `stream_event.schema.json`.

---

## 4. Detailed Component Design

### 4.1 `lc-router` (Basic VRAM-Aware Model Router)
- **Hardware Auto-Detection:** Reads `HARDWARE_PROFILE` env var if set; otherwise probes `nvidia-smi` (CUDA VRAM → `cuda-24gb`/`48gb`/`80gb`) or macOS `sysctl` (`Apple Silicon` → `metal-24gb`).
- **Role Classifier (`classifier.rs`):** Deterministic rules first (zero GPU cost):
  - Image/PDF/P&ID attachments → `ModelRole::Vision`
  - Code / Python / script / formula / debug keywords → `ModelRole::Coder`
  - Short summary / compaction / JSON repair → `ModelRole::Fast`
  - SOP/manual indexing → `ModelRole::Embedder`
  - Multi-step planning / approval note synthesis → `ModelRole::Planner`
- **VRAM Swap Lock (`scheduler.rs`):**
  - `single_active_heavy` (24 GB): tracks loaded heavy model, evicts previous heavy model before loading new one (exempts tiny `fast`/`embedder` models), increments `swap_count`.
  - `concurrent_resident` (48 GB+ CUDA): keeps all roles resident (`swap_count == 0`).
- **Zero-Egress Client (`client.rs`):**
  - **MUST** call `lc_sovereignty::validate_local_url()` before every request; increments `EgressCounter`.
  - Supports **native tool calling** (`supports_tools: true`, `gbnf`/`xgrammar`) AND **structured-JSON prompt fallback** (`supports_tools: false`, e.g., `qwen2.5vl:7b`).

### 4.2 `lc-agent` (Agent Loop + Harness Loop)
- **Static-First Context Assembly:** `[System Identity] -> [6 Eager Tools + Lazy Catalog] -> [Rules/Skill Manifest] -> [Compaction Checkpoint] -> [Pinned Constraints] -> [Recent Tail]` for max prefix-cache hits.
- **3-Tier Local Compaction (`compactor.rs`):**
  - Tier 1 (`>55%`): deterministic pruning of old tool outputs (`>800` tokens, older than 4 turns) to artifact references.
  - Tier 2 (`>70%`): offload intermediate blobs; preserve recent verbatim tail.
  - Tier 3 (`>82%`): invoke `fast` role to summarize older turns into structured checkpoint (`Goal`, `Facts`, `Numbers/Units`, `Files`, `Open Steps`).
- **Harness Loop Safeguards (`loop_engine.rs`):**
  - Every tool call passes `lc_policy::evaluate()` (`Hooks -> DENY -> ASK -> Role/Mode -> ALLOW -> Sandbox`).
  - Partitions batch into `READ_SAFE` (parallel) vs `MUTATING` (serial FIFO + workspace lock).
  - Hard guards: `MAX_TURNS = 20`, **3x repeated-error circuit breaker**.
  - Logs every decision, model switch, and egress snapshot to `lc_audit::AuditChain`.

### 4.3 `lc-server` (Local Manager Daemon)
- Binds strictly to `127.0.0.1:${LC_PORT:-8080}` (configurable to internal Docker bridge).
- **Endpoints:**
  - `GET /api/health` — daemon status, version (`0.3.0`), active profile.
  - `POST /api/auth/login` — local auth issuing HMAC-SHA256 signed JWT (secret from env `LC_JWT_SECRET`, never hardcoded; fails closed if missing in non-dev mode).
  - `GET /api/models` — loaded models, VRAM budget, `swap_policy`, `swap_count`.
  - `POST /api/tasks` — create task, auto-select model role, emit `model_selected` + `egress_snapshot`.
  - `POST /api/tasks/{id}/approve` — approve/deny pending `permission_ask` gate.
  - `GET /api/tasks/{id}/events` — typed `stream-json` event stream conforming to `contracts/events/stream_event.schema.json`.
  - `GET /api/audit/events` — read hash-chained `AuditChain` + integrity status (`admin`/`reviewer` only).
  - `GET /api/network/status` — live `EgressCounter` snapshot (`external_calls: 0`, `allowed_local_calls`, `blocked_attempts`).

---

## 5. Parallel Subagent Allocation (Per `.agents/ROUTING.md`)

| Slice | Effort & Model | Owned Paths | Forbidden Paths |
| :--- | :--- | :--- | :--- |
| **Slice 1 (`lc-router`)** | **`medium`** (`inherit`) | `rust_daemon/crates/lc-router/**` | `lc-agent/**`, `lc-server/**`, `backend/**`, `contracts/**` |
| **Slice 2 (`lc-agent`)** | **`medium`** (`inherit`) | `rust_daemon/crates/lc-agent/**` | `lc-router/**`, `lc-server/**`, `backend/**`, `contracts/**` |
| **Slice 3 (`lc-server`)** | **`medium`** (`inherit`) *(after Slice 1 & 2 APIs lock)* | `rust_daemon/crates/lc-server/**`, `rust_daemon/Cargo.toml` | `lc-router/**`, `lc-agent/**`, `backend/**` |
| **Parent Integration** | Parent agent | `docs/STRUCTURE.md`, `docs/stages.md`, `VERSION`, `CHANGELOG.md`, `docs/VERSION_LEDGER.md`, full verification & commit | — |

---

## 6. Verification Plan (Stage 2 Exit Gate)

```bash
# 1. All Rust crates (R1 + R2) compile with zero warnings & pass tests offline
cd rust_daemon && cargo test --offline && cd ..

# 2. Contract & Python regression tests remain green
python3 -m unittest discover -s testing/contracts -v
python3 -m unittest discover -s testing/backend/unit -v

# 3. Sovereignty & secret scans
python3 scripts/verify_no_secrets.py && python3 scripts/verify_no_egress.py

# 4. Live offline smoke test (Wi-Fi OFF on M4 Pro with local Ollama running)
#    - Start lc-server bound to 127.0.0.1:8080
#    - Submit a coding prompt -> confirm role=coder selected
#    - Submit a planning/doc prompt -> confirm role=planner selected & swap_count incremented
#    - Query /api/network/status -> confirm external_calls == 0
#    - Query /api/audit/events -> confirm hash-chain integrity == valid
```

---

## 7. Version & Rollback Plan

- **Branch:** `feat/stage-2-daemon-router-agent` (off `v0.2.0`)
- **Commits:**
  1. `feat(router): add lc-router with YAML profile loader, role classifier, and VRAM swap lock`
  2. `feat(agent): add lc-agent loop engine, state machine, and 3-tier local compactor`
  3. `feat(server): add lc-server daemon with local auth, streaming events, and egress status`
  4. `chore(release): bump version to 0.3.0 and update ledger`
- **Tag:** `git tag -a v0.3.0 -m "release(v0.3.0): Stage 2 Rust R2 daemon, model router, and agent loop"`
- **Safe Rollback:** `git switch feat/stage-0-1-contracts-and-rust-r1` (or `git checkout v0.2.0`).

---

## 8. Confirm Before Starting Stage 2 Implementation

1. **HTTP / Async stack:** **Option A** (`axum` + `tokio` + `serde` + `reqwest`, vendored once offline) or **Option B** (pure Rust `std` HTTP/1.1 + SSE, zero external crates)?
2. **Local auth for MVP:** HMAC-SHA256 JWT using `LC_JWT_SECRET` env var with 3 seeded dev/demo roles (`admin`, `engineer`, `reviewer`)?
3. **Merge `feat/stage-0-1-contracts-and-rust-r1` into `main` first** (recommended so `main` sits cleanly at `v0.2.0`), or branch Stage 2 directly off `feat/stage-0-1-contracts-and-rust-r1`?
