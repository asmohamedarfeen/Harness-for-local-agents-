# LocalCodex Developer Structure & Debugging Guide

> **Audience:** Engineers extending **LocalCodex** (MRPL Problem Statement 26117).
> **Companion Specs:** [ARCHITECTURE.md](../ARCHITECTURE.md) · [PRD.md](../PRD.md) · [Implementation Plan](./plans/2026-12-24-scaffold-swarm-effort-router.md)

---

## 1. Annotated Directory Tree

```text
Harness-for-local-agents-/
├── backend/
│   ├── __init__.py
│   ├── main.py                       # FastAPI daemon entrypoint & health/router wiring
│   ├── core/                         # Shared infrastructure (config, errors, logging, debug)
│   │   ├── config.py                 # Loads config/models.yaml + hardware/effort profiles
│   │   ├── debug.py                  # DebugTracer, DebugSpan, trace_span() ring buffer
│   │   ├── errors.py                 # Typed domain exceptions (ModelRoutingError, ModelSwapError, ...)
│   │   └── logging.py                # Structured JSON/key-value logging with trace_id correlation
│   ├── shared/                       # Shared dataclasses & stdlib helpers (SubtaskSpec, RoutingDecision, etc.)
│   ├── models/                       # Local inference routing & engine adapters
│   │   ├── effort_router.py          # EffortAutoRouter (LOW vs MEDIUM + automatic escalation)
│   │   ├── router.py                 # ModelRouter (VRAM swap lock, decision_history, status)
│   │   └── adapters/                 # OllamaAdapter (Metal/GBNF) & VLLMAdapter (CUDA/APC/XGrammar)
│   ├── swarm/                        # Hardware-aware parallel sub-agent scheduler & aggregator
│   │
│   │   # --- Uniform Feature Modules (11 independent domain slices) ---
│   ├── auth/                         # Local JWT issuance + RBAC (admin / engineer / reviewer)
│   ├── users/                        # Local user CRUD + AD/LDAP adapter boundary
│   ├── agent/                        # Inner Agent Loop, 3-tier local compactor, task state machine
│   ├── tools/                        # 6 eager tools, lazy MCP registry, read-parallel/write-serial, policy gate
│   ├── ocr/                          # Offline Docling/PaddleOCR/Tesseract + overlapping P&ID tiling + VLM
│   ├── rag/                          # Hybrid BM25 (tsvector) + pgvector HNSW + RRF search
│   ├── deliverables/                 # DOCX approval notes, live-formula XLSX, LibreOffice QA verify loop
│   ├── sandbox/                      # Docker --network none runner + .shadow_git/ checkpoints & rollback
│   ├── audit/                        # Hash-chained PostgreSQL audit_events + append-only JSONL rollouts
│   ├── network_monitor/              # Live zero-egress monitor (external_calls == 0) & proof export
│   └── cli/                          # Thin local CLI/TUI client speaking stream-json / ACP to daemon
├── frontend/                         # Offline React + Vite + TS + Tailwind (zero CDNs / Google Fonts)
│   ├── README.md
│   └── src/
│       ├── components/               # Chat, DiffViewer, ApprovalCard, EgressMonitor, ArtifactPreview
│       ├── pages/                    # WorkbenchPage, KnowledgeBasePage, AuditPage, AdminModelsPage
│       ├── layouts/                  # SovereignShell (sidebar + canvas + zero-egress proof badge)
│       ├── hooks/                    # useAgentStream, usePermissions, useEgressStatus
│       ├── services/                 # REST + WebSocket clients ONLY
│       ├── store/                    # Sessions, tasks, model/effort badges, artifacts
│       ├── routes/                   # Role-gated routes
│       └── utils/                    # Pure display & SHA-256 helpers
├── config/
│   ├── models.yaml                   # Top-level hardware detection & profile index
│   ├── policy.yaml                   # Deny-first rules & RBAC capability matrix
│   ├── profiles/                     # metal-24gb.yaml, cuda-24gb/48gb/80gb.yaml, effort_routing.yaml
│   └── skills/                       # Progressive SKILL.md SOP playbooks + .hook-trust SHA-256 rules
├── db/                               # migrations/, schema/, seed/ (PostgreSQL + pgvector)
├── deploy/                           # docker/, compose/, nginx/, scripts/ (mac-metal & linux-cuda)
├── scripts/                          # verify_no_secrets.py, verify_no_egress.py, verify_conventional_commit.py
├── testing/
│   ├── backend/                      # unit/, integration/, api/
│   └── frontend/                     # unit/, integration/, e2e/
└── docs/                             # STRUCTURE.md, plans/, VERSION_LEDGER.md
```

---

## 2. Uniform Feature Module Anatomy

Every feature module under `backend/<module>/` follows the exact same 5-file layout:

```text
api.py  ──▶  service.py  ──▶  repository.py  ◀──  schemas.py
(HTTP/WS     (Business        (Protocol /         (Pure stdlib
 or CLI       rules +          PostgreSQL,         @dataclass DTOs,
 contract)    trace_id logs)   pgvector, JSONL)    zero I/O)
```

| File | Responsibility | Why It Is Easy to Write, Reuse & Debug |
| :--- | :--- | :--- |
| `__init__.py` | Module docstring + exports primary `*Service` | Instant overview of module boundary; clean single import site. |
| `schemas.py` | Pure stdlib `@dataclass(slots=True)` input/output DTOs | Zero framework coupling; works in unit tests without FastAPI/DB installed. |
| `repository.py` | `@runtime_checkable Protocol` storage interface | Swap PostgreSQL/`pgvector`/JSONL in production with in-memory fakes in unit tests. |
| `service.py` | Business logic accepting injected `repository` + `logger` | Constructor injection + `trace_id` logging makes failures trivial to isolate. |
| `api.py` | Route/command contract metadata (`ROUTE_PREFIX`, `ROUTES` or `COMMANDS`) | Keeps endpoint contracts inspectable and decoupled from service logic. |

---

## 3. Autonomous Effort & Model Auto-Routing (`EffortAutoRouter` + `ModelRouter`)

Instead of forcing users to manually pick a model or reasoning budget, `EffortAutoRouter` (`backend/models/effort_router.py`) inspects each `SubtaskSpec` deterministically using rules in `config/profiles/effort_routing.yaml`:

```mermaid
flowchart TD
    IN["SubtaskSpec (prompt, attachments, has_tools, overrides)"] --> SIG["Extract Signals (vision, code, planner, fast, prompt_chars)"]
    SIG -->|"Attachments or vision/OCR cues"| MED_VL["Effort: MEDIUM | Role: vision"]
    SIG -->|"Code, calc, formula, XLSX cues"| MED_COD["Effort: MEDIUM | Role: coder"]
    SIG -->|"Plan, approval note, DOCX, audit, >600 chars, tools"| MED_PLN["Effort: MEDIUM | Role: planner"]
    SIG -->|"Short lookup, summary, format, JSON fix (<=600 chars)"| LOW_FST["Effort: LOW | Role: fast"]
    LOW_FST -->|"Runtime failure >= 2 OR confidence < 0.65"| ESC["should_escalate() -> escalate() to MEDIUM (planner/coder/vision)"]
```

- **Low Effort (`EffortLevel.LOW`):** Uses the `fast` (or `embedder`) role with tighter budgets (`max_turns=4`, `token_budget=2048`, `timeout_s=30` in `effort_routing.yaml`).
- **Medium Effort (`EffortLevel.MEDIUM`):** Uses specialist roles (`planner`, `coder`, `vision`) with fuller budgets (`max_turns=12`, `token_budget=8192`, `timeout_s=180`).
- **Automatic Escalation (`LOW -> MEDIUM`):** When a `LOW`-effort run fails (`failure_count >= escalate_after_failures`) or returns low confidence (`< low_confidence_threshold`, default `0.65`), `EffortAutoRouter.should_escalate()` triggers `EffortAutoRouter.escalate()`, upgrading the subtask to `MEDIUM` on the best specialist role and recording `escalated_from` + `escalation_reason` in `RoutingDecision.signals`.

---

## 4. Hardware-Aware Parallel Swarm Scheduling

`ModelRouter.ensure_loaded()` (`backend/models/router.py`) enforces the active hardware profile's `SwapPolicy` under an atomic `asyncio.Lock` (`_swap_lock`), while the swarm scheduler adapts worker concurrency:

| Hardware Profile | `swap_policy` | Swarm Execution Strategy | Why |
| :--- | :--- | :--- | :--- |
| **`metal-24gb`** (M4 Pro 24 GB) / **`cuda-24gb`** | `single_active_heavy` | **Role-batched execution** (`batch_by_role_when_swapping: true`, max 2 workers): run `vision` / OCR subtasks together first, unload heavy model once, then run `planner` / `coder` subtasks. | Prevents SSD/VRAM model swap thrashing and OOM on 24 GB memory ceilings. |
| **`cuda-48gb`** / **`cuda-80gb+`** | `concurrent_resident` | **Parallel execution** (up to 4 workers concurrently): `vision`, `planner`, `coder`, and `fast` stay resident in GPU VRAM simultaneously with vLLM APC + XGrammar. | Zero swap latency; full multi-worker throughput. |

---

## 5. Step-by-Step Debugging Checklist

When a task, model swap, or swarm run misbehaves, inspect signals in this order:

1. **Follow `trace_id`:** Check structured logs (`backend/core/logging.py`) for the failing request's `trace_id`, `task_id`, and `subtask_id`.
2. **Inspect `DebugTracer` Spans:** Call `tracer.spans_for_trace(trace_id)` (or `tracer.to_list()`) in `backend/core/debug.py` to view nested `DebugSpan` timings (`parent_span_id`, `duration_ms`, `status`, `error`).
3. **Inspect Swarm Schedule (`explain_plan`):** Before/during swarm execution, inspect the scheduler's `explain_plan` output to confirm whether subtasks were grouped by role (`single_active_heavy`) or dispatched concurrently (`concurrent_resident`).
4. **Inspect `ModelRouter.decision_history` & `status()`:** Read `router.decision_history` to see every `RoutingDecision` (`effort`, `model_role`, `model_id`, `reason`, `confidence`, `signals`, `escalated_from`), and `router.status()` to check `swap_count` and `loaded_heavy_models`.
5. **Inspect Typed Event Stream & Rollout:** Check `/ws/tasks/{id}` (`stream-json` events: `model_selected`, `thought_delta`, `tool_call`, `permission_ask`, `tool_result`, `egress_snapshot`) and `audit/rollouts/<task_id>.jsonl` (`AuditService.verify_chain`).
6. **Verify Zero-Egress Gate:** Check `NetworkMonitorService.get_status()` (`external_calls` must remain `0`) and run `python scripts/verify_no_egress.py` + `python scripts/verify_no_secrets.py`.

---

## 6. Extending LocalCodex Safely

### Adding a New Backend Feature Module
1. Create `backend/<new_module>/` with the standard 5 files: `__init__.py`, `schemas.py`, `repository.py`, `service.py`, `api.py`.
2. Keep `schemas.py` pure stdlib `@dataclass(slots=True)` and inject `repository` + `logger` into `<Module>Service`.
3. Add unit tests in `testing/backend/unit/` using an in-memory fake repository, then wire routes in `backend/main.py` and `config/policy.yaml`.

### Adding a New Open-Weight Model (Zero App Code Changes)
1. Pre-load weights locally (GGUF/MLX for Ollama or AWQ/FP8 for vLLM — never pull at runtime).
2. Update the target role entry (`planner`, `coder`, `vision`, `fast`, `embedder`) in the relevant `config/profiles/<profile>.yaml`, setting `model_id`, `context_limit`, `tool_grammar` (`gbnf` or `xgrammar`), and `tool_call_parser` (for vLLM).
3. Run the unit & routing smoke tests to verify `ModelRouter.status()` and tool JSON validity.

### Adding a New `SKILL.md` SOP Playbook
1. Create `config/skills/<skill-name>/SKILL.md` following `config/skills/README.md` (concise frontmatter, zero external URLs, offline SOP steps).
2. If the skill includes helper scripts, record their SHA-256 checksums in `.hook-trust` so the Harness `PreTool` trust check passes.
3. Reference `skill_id` in task submissions or allow `skill.read` (`skill_mcp`) to lazy-load it on demand.
