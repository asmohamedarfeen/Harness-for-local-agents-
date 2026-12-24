# Changelog

All notable changes to **LocalCodex (Sovereign On-Premise Agentic AI Workbench — PS 26117)** will be documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
