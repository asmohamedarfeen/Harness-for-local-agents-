# Changelog

All notable changes to **LocalCodex (Sovereign On-Premise Agentic AI Workbench — PS 26117)** will be documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-12-24

### Added
- Modular, reusable, easy-to-debug repository structure aligned with `ARCHITECTURE.md` Section 15 (`backend/`, `frontend/`, `config/`, `db/`, `deploy/`, `scripts/`, `testing/`, `docs/`).
- Shared backend foundation (`backend/core/` and `backend/shared/`) with structured correlation logging (`trace_id`, `task_id`, `worker_id`), typed errors, debug timing spans, and loopback-only config validation.
- Autonomous agent-decided **Effort & Model Auto-Router** (`backend/models/effort_router.py`, `backend/models/router.py`) routing subtasks between `low` and `medium` effort and model roles (`fast`, `planner`, `coder`, `vision`, `embedder`) with automatic escalation and full decision explanations.
- Hardware-aware **Parallel Swarm Sub-Agent Engine** (`backend/swarm/`) supporting concurrent execution on `concurrent_resident` CUDA profiles and role-batched execution on `single_active_heavy` 24 GB profiles.
- Declarative YAML hardware profiles (`metal-24gb`, `cuda-24gb`, `cuda-48gb`, `cuda-80gb`), `effort_routing.yaml`, `models.yaml`, and deny-first `policy.yaml`.
- Offline governance hooks (`.agents/hooks.json`) and stdlib verification scripts (`scripts/verify_no_secrets.py`, `scripts/verify_no_egress.py`, `scripts/verify_conventional_commit.py`).
- Unit test suite (`testing/backend/unit/`) using pure Python 3.12 stdlib `unittest`.
- Architecture guide `docs/STRUCTURE.md` and implementation plan `docs/plans/2026-12-24-scaffold-swarm-effort-router.md`.
