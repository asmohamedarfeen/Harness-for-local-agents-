# Changelog

All notable changes to **LocalCodex (Sovereign On-Premise Agentic AI Workbench — PS 26117)** will be documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.1.0] - 2026-12-25

### Added
- **Windows & macOS Hardware Profiles:** Added `config/profiles/win-cuda-ollama.yaml` (Windows 11 native NVIDIA CUDA via Ollama) and `config/profiles/win-cpu-ollama.yaml` (Windows 11 CPU fallback via Ollama).
- **Cross-Platform Launch & Backup Scripts:** Added `deploy/compose/compose.win-ollama.yml`, `deploy/scripts/backup_local.ps1` (ZIP + SHA-256 manifest), `deploy/scripts/start_local.ps1` (Windows native launcher with `-DryRun` and CUDA/CPU auto-detection), and `deploy/scripts/start_local.sh` (macOS Apple Silicon Metal launcher with `--dry-run` and Ollama KV/flash-attention tuning).
- **Python Backend Auto-Detection:** Added `win-cuda-ollama` and `win-cpu-ollama` built-in profiles and `detect_default_profile()` in `backend/core/config.py`, plus `testing/backend/unit/test_win_mac_profiles.py`.
- **Plan:** Added `docs/plans/2026-12-25-win-mac-optimization.md`.

### Changed
- **Rust Router OS Detection (`lc-router`):** Added `win-cuda-ollama` and `win-cpu-ollama` to `KNOWN_PROFILE_IDS` and implemented OS/CUDA-aware `detect_profile_id_for()` and `detect_cuda_available()`. Updated `test_detect_profile_id_returns_known` in `lc-router::tests`.

### Security
- **Cross-Platform Policy Hardening (`lc-policy`):** Blocked Windows destructive shell patterns (`Remove-Item -Recurse -Force C:\`, `Format-Volume`, `del /s /q C:\`, `rd /s /q C:\`, `rmdir /s /q C:\`), Windows egress commands (`iwr`, `irm`, `Invoke-WebRequest`, `Invoke-RestMethod`, `bitsadmin`, `certutil`, plus `.exe` and backslash-path variants), Windows/macOS sensitive system paths (`C:\Windows`, `C:\Program Files`, `C:\ProgramData`, `/System`, `/Library/Keychains`), and user credential directories (`/.ssh`, `/.aws`, `/.gnupg`).

## [1.0.0] - 2026-12-25

### Added
- **Stage 6 — Model Optimizer, Load Balancer & Air-Gapped Deploy (`v1.0.0` MVP Complete):**
  - `lc-router::balancer`: Deterministic FNV-1a sticky-session APC prefix-cache routing, health tracking with automatic failover/recovery, `PriorityQueue` (`Interactive` ahead of `Batch`), and `validate_local_url` enforcement on every replica.
  - `deploy/compose/`: Air-gapped Docker Compose profiles (`compose.yml`, `compose.mac-metal.yml`, `compose.linux-cuda.yml`) with `internal: true`, hardened `network_mode: "none"` sandbox worker, offline env flags, and zero hardcoded secrets.
  - `deploy/scripts/backup_local.sh`: Local tar archive backup + SHA-256 manifest generator (macOS `shasum` / Linux `sha256sum`).
- **Docs:** Added `docs/progress/progress.5-2026-12-25-1145.md` and `docs/plans/2026-12-25-stage-6-optimizer-load-balancer.md`.

## [0.6.0] - 2026-12-25

### Added
- **Stage 5 — Offline Web UI Workbench (`frontend/`):** Zero-download native ES-module UI (**0 MB `node_modules`**, **0 CDNs/Google Fonts**, **0 `innerHTML` XSS sinks**):
  - `frontend/index.html`, `src/styles/index.css` (industrial dark/slate sovereign theme, system fonts only), `src/services/api.js` (single REST + SSE client layer for all `lc-server` endpoints), `src/main.js`.
  - Components: `egressBadge.js` (live `EXTERNAL CALLS: 0` emerald pill / crimson alert), `modelChip.js`, `approvalCard.js`, `artifactCard.js`.
  - Pages: `loginPage.js`, `workbenchPage.js` (task composer, approval gate, SSE stream, direct OCR/RAG/Sandbox worker quick-panel, reviewer read-only lock), `auditPage.js` (hash-chain integrity banner + JSONL export), `modelsPage.js`.
  - Verification: `testing/frontend/unit/test_frontend_offline.py` (**5/5 tests** checking imports, routes, zero external URLs, zero `innerHTML`).
- **Docs:** Added `docs/progress/progress.4-2026-12-25-1137.md` and `docs/plans/2026-12-25-stage-5-web-ui.md`.

## [0.5.0] - 2026-12-25

### Added
- **Stage 4 — Python Specialist Workers & Rust↔Python RPC Bridge (`backend/` + `lc-server`):** Pure Python stdlib implementations with optional runtime hooks for heavy libs:
  - `backend/ocr/`: `tiler.py` (overlapping P&ID tile splitter & tag deduplicator), magic-byte MIME/size validation, VLM escalation (`<0.80`), and `dispatch_ocr_action`.
  - `backend/rag/`: Table/tag-preserving semantic chunker, BM25 lexical scoring (exact tag boost), cosine similarity, Reciprocal Rank Fusion (RRF), and `dispatch_rag_action`.
  - `backend/sandbox/`: AST safety scanner, hardened Docker `--network none` command builder, isolated `sys.executable -I` calculation runner, and `dispatch_sandbox_action`.
  - `backend/deliverables/`: Pure-stdlib OOXML `.docx` approval note & live-formula `.xlsx` workbook builders, formula error QA (`#REF!`/`#DIV/0!`/`#VALUE!`/`#NAME?`/`#N/A`/`#NUM!`), LibreOffice detection, SHA-256 sealing, and `dispatch_deliverables_action`.
  - `backend/worker_runner.py` & `lc-server` `POST /api/workers/run` (RBAC + `lc-policy` + `lc-audit` gated JSON stdin/stdout RPC matching `contracts/workers/worker_rpc.schema.json`).
- **Docs:** Added `docs/progress/progress.3-2026-12-25-1130.md` and `docs/plans/2026-12-25-stage-4-python-workers.md`.

## [0.4.0] - 2026-12-25

### Added
- **Stage 3 — Thin Local CLI (`rust_daemon/crates/lc-cli`):** Pure Rust `std` static CLI speaking strictly to `lc-server` over loopback HTTP/1.1 + SSE (`stream-json`) with `lc_sovereignty::validate_local_url` enforcement before every socket open.
  - Subcommands: `health`, `login`, `models`, `run`, `approve`, `audit`, `egress` (+ `--url`, `--json` flags).
- **Docs:** Added `docs/progress/progress.2-2026-12-25-1125.md` and `docs/plans/2026-12-25-stage-3-cli.md`.

## [0.3.0] - 2026-12-25

### Added
- **Stage 2 — Rust R2 Manager Daemon, Model Router & Agent Loop (`rust_daemon/`):** Built 100% pure Rust `std` (Option B — zero external downloads, clean upgrade path to `axum`/`tokio` later):
  - `lc-router`: Full YAML loader for all 4 hardware profiles (`metal-24gb`, `cuda-24gb`, `cuda-48gb`, `cuda-80gb`), deterministic task→role classifier, VRAM swap lock (`single_active_heavy` vs `concurrent_resident`), and local-only `/v1/chat/completions` HTTP/1.1 client with `supports_tools: false` structured-JSON fallback and `EgressCounter` enforcement.
  - `lc-agent`: 11-state task state machine, static-first prompt assembler, 3-tier local context compactor (55% / 70% / 82%), 6 eager core tools + lazy MCP catalog + `partition_batch`, 20-turn cap, 3x repeated-error circuit breaker, and `lc-policy` + `lc-audit` harness evaluation.
  - `lc-server`: Runnable loopback-only (`127.0.0.1`) HTTP/1.1 + SSE daemon with pure-Rust RFC 2104 HMAC-SHA256 JWT (`LC_JWT_SECRET` from env, fail-closed), RBAC-enforced endpoints (`/api/health`, `/api/auth/login`, `/api/models`, `/api/tasks`, `/api/tasks/{id}/approve`, `/api/tasks/{id}/events`, `/api/audit/events`, `/api/network/status`), and ephemeral loopback integration tests.
- **Docs:** Added `docs/progress/` (`progress.1-2026-12-25-1116.md`) and `docs/plans/2026-12-25-stage-2-daemon-router-agent.md`.

## [0.2.0] - 2026-12-25

### Added
- **Stage 0 — Shared Cross-Language Contracts (`contracts/`):** Draft 2020-12 JSON Schemas (`stream_event.schema.json`, `worker_rpc.schema.json`), `contracts/README.md`, and pure stdlib validation tests (`testing/contracts/test_contract_schemas.py`).
- **Stage 0 — Structure 2+ Placeholders:** `config/templates/`, `docs/adrs/`, `testing/contracts/`, `testing/fixtures/`.
- **Stage 1 — Pure Rust `std` Foundation (`rust_daemon/` R1):** Zero-external-dependency Cargo workspace containing:
  - `lc-core`: `TraceContext`, `LcError`, JSON escaping & structured logging, `TimingSpan`, and profile YAML summary reader.
  - `lc-sovereignty`: FIPS 180-4 pure-Rust SHA-256 (verified vs NIST vectors), loopback/internal URL allowlist validator (blocks userinfo bypasses & external hosts), and `EgressCounter`.
  - `lc-audit`: Tamper-evident SHA-256 `AuditChain` with `verify_all()`, JSONL serialization, and append-only file roundtrip verification.
  - `lc-policy`: Deny-first 6-stage policy gate matching `config/policy.yaml` (`Hooks -> DENY -> ASK -> Role/Mode -> ALLOW -> Sandbox`) with RBAC roles and fail-closed defaults.
- **Docs:** Added `docs/stages.md` (staged execution roadmap) and `docs/plans/2026-12-25-stage-0-and-stage-1.md`.

### Changed
- Updated `docs/STRUCTURE.md` to reflect **Structure 2+** (Hybrid Rust Control Plane + Isolated Python Specialist Workers + Shared `contracts/`).

## [0.1.0] - 2026-12-24

### Added
- Modular, reusable, easy-to-debug repository structure aligned with `ARCHITECTURE.md` Section 15 (`backend/`, `frontend/`, `config/`, `db/`, `deploy/`, `scripts/`, `testing/`, `docs/`).
- Shared backend foundation (`backend/core/` and `backend/shared/`) with structured correlation logging (`trace_id`, `task_id`, `worker_id`), typed errors, debug timing spans, and loopback-only config validation.
- Role-based VRAM-aware `ModelRouter` (`backend/models/router.py`) and local inference adapter stubs (`ollama`, `vllm`) aligned with `ARCHITECTURE.md` Section 7.
- 11 uniform backend feature module skeletons (`auth`, `users`, `agent`, `tools`, `ocr`, `rag`, `deliverables`, `sandbox`, `audit`, `network_monitor`, `cli`) using `api.py` / `service.py` / `repository.py` / `schemas.py`.
- Declarative YAML hardware profiles (`metal-24gb`, `cuda-24gb`, `cuda-48gb`, `cuda-80gb`), `models.yaml`, and deny-first `policy.yaml`.
- Offline governance hooks (`.agents/hooks.json`) and stdlib verification scripts (`scripts/verify_no_secrets.py`, `scripts/verify_no_egress.py`, `scripts/verify_conventional_commit.py`).
- **Agent-side** parallel swarm & auto-effort/model routing policy (`.agents/swarm-routing.yaml`, `.agents/ROUTING.md`) for Antigravity, Codex CLI, and Claude Code (`low` vs `medium` effort + automatic `low -> medium` escalation).
- Unit test suite (`testing/backend/unit/`) using pure Python 3.12 stdlib `unittest`.
- Architecture guide `docs/STRUCTURE.md` and `.gitattributes` for consistent LF line endings.

### Removed
- Removed misplaced product-side `effort_router.py`, `config/profiles/effort_routing.yaml`, and `backend/swarm/` so effort/model auto-routing lives strictly in `.agents/` for coding agents, keeping `LocalCodex` aligned with `ARCHITECTURE.md`.
