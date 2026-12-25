# Changelog

All notable changes to **LocalCodex (Sovereign On-Premise Agentic AI Workbench — PS 26117)** will be documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
