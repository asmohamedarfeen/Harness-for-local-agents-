# Implementation Plan — Modular File Structure, Parallel Swarm & Effort Auto-Router

- **Date:** 2026-12-24
- **Branch:** `feature/scaffold-swarm-effort-router` (branched safely from `main` at `8a65170`)
- **Version Bump:** `0.1.0` (initial repository scaffold — minor/foundation release)
- **Safety Guarantee:** Zero modifications to existing documentation files (`AGENTS.md`, `ARCHITECTURE.md`, `PRD.md`, `ps.md`, `README.md`). `main` remains untouched.

## 1. Goal & Non-Goals

### Goal
Create a clean, reusable, easy-to-debug repository structure aligned with `ARCHITECTURE.md` Section 15, enhanced with:
1. Shared foundation modules (`backend/core/`, `backend/shared/`) with structured correlation logging, typed domain errors, and lightweight debug tracing.
2. Autonomous **Effort & Model Auto-Router** (`backend/models/effort_router.py`, `backend/models/router.py`) where the agent decides `low` vs `medium` effort and selects the right local model role (`fast`, `planner`, `coder`, `vision`, `embedder`) with automatic escalation (`low -> medium`) on failure/low confidence.
3. Hardware-aware **Parallel Swarm Sub-Agent Engine** (`backend/swarm/`) supporting concurrent execution on `cuda-48gb+` and role-batched execution on `metal-24gb` / `cuda-24gb` (`single_active_heavy`) to prevent OOM/swap thrashing.
4. Governance & zero-egress guard scripts (`.agents/hooks.json`, `scripts/verify_*.py`, `VERSION`, `CHANGELOG.md`, `docs/VERSION_LEDGER.md`).
5. Pure Python 3.12 stdlib unit tests verifying routing, escalation, hardware-aware scheduling, parallel swarm aggregation, and debug trace correlation offline.

### Non-Goals
- Full FastAPI route wiring, database migrations, Docker image builds, or live LLM/OCR downloads (those belong to Milestones M1–M2).
- Modifying any existing PRD/Architecture/Governance markdown documents.
- Merging into `main` without user review.

## 2. Locked Engineering Choices
- **Runtime:** Python 3.12 stdlib core (zero required pip packages for tests/router/swarm/scripts); optional production stack documented in `pyproject.toml`.
- **Sovereignty:** Loopback-only (`127.0.0.1` / `localhost` / internal Docker hostnames), zero external URLs/CDNs/telemetry, zero hardcoded secrets.
- **Debugging First:** Every operation carries `trace_id`, `task_id`, `worker_id`, explicit `RoutingDecision.reason` + `signals`, and timing spans.
- **Reuse First:** Uniform module template (`__init__.py`, `api.py`, `service.py`, `repository.py`, `schemas.py`) across feature modules.

## 3. Subagent Allocation (Parallel, Auto-Routed Effort, Disjoint Ownership)

| Slice | Subagent Effort / Model | Owned Paths |
| :--- | :--- | :--- |
| **A — Infra & Config** | `low` (`flash`) | `.gitignore`, `pyproject.toml`, `.agents/hooks.json`, `config/**`, `scripts/**`, `db/**`, `deploy/**` |
| **B — Core, Router & Swarm** | `medium` (`inherit`) | `backend/__init__.py`, `backend/main.py`, `backend/core/**`, `backend/shared/**`, `backend/models/**`, `backend/swarm/**` |
| **C — Modules, Frontend & Docs** | `low` (`flash`) | `backend/{auth,users,agent,tools,ocr,rag,deliverables,sandbox,audit,network_monitor,cli}/**`, `frontend/**`, `testing/{backend/integration,backend/api,frontend}/**`, `docs/STRUCTURE.md` |
| **Parent — Integration & QA** | `high` (coordinator) | `docs/plans/**`, `VERSION`, `CHANGELOG.md`, `docs/VERSION_LEDGER.md`, `testing/backend/unit/**`, full verification & git commit |

## 4. Verification Plan
1. Run `python -m unittest discover -s testing/backend/unit -v` (all unit tests pass).
2. Run `python scripts/verify_no_secrets.py` (0 secrets found).
3. Run `python scripts/verify_no_egress.py` (0 unauthorized external URLs in code).
4. Verify existing docs (`AGENTS.md`, `ARCHITECTURE.md`, `PRD.md`, `ps.md`, `README.md`) have zero diff against `main`.
5. Run `git status` and commit with Conventional Commit format via `scripts/verify_conventional_commit.py`.

## 5. Rollback Plan
- All work lives on `feature/scaffold-swarm-effort-router`.
- Safe rollback: `git checkout main` (branch stays isolated and intact for inspection).
