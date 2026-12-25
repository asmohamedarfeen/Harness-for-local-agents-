# LocalCodex Developer Structure & Debugging Guide

> **Audience:** Engineers extending **LocalCodex** (MRPL Problem Statement 26117).  
> **Companion Specs:** [ARCHITECTURE.md](../ARCHITECTURE.md) · [PRD.md](../PRD.md) · [Agent Routing Policy](../.agents/ROUTING.md)

---

## 1. Annotated Directory Tree

```text
Harness-for-local-agents-/
├── .agents/                          # Coding-agent governance (NOT part of LocalCodex runtime)
│   ├── hooks.json                    # Lifecycle hooks (SessionStart, PreEdit, PostEdit, PreCommit...)
│   ├── swarm-routing.yaml            # Auto-routed low/medium effort & model policy (Antigravity/Codex/Claude)
│   └── ROUTING.md                    # Human/agent guide to parallel swarm & auto-escalation rules
├── rust_daemon/                      # CONTROL PLANE (Hybrid Structure 2+ — Cargo workspace)
│   ├── Cargo.toml
│   └── crates/
│       ├── lc-core/                  # (R1) TraceContext, LcError, JSON logs, TimingSpan, profile reader
│       ├── lc-sovereignty/           # (R1) Pure-std SHA-256, loopback URL validator, EgressCounter
│       ├── lc-audit/                 # (R1) SHA-256 hash-chain AuditChain + JSONL append/verify
│       ├── lc-policy/                # (R1) 6-stage deny-first policy gate mirroring config/policy.yaml
│       ├── lc-router/                # (R2) Profile loader, role classifier, VRAM swap lock, local HTTP client
│       ├── lc-agent/                 # (R2) Task state machine, 3-tier compactor, eager/lazy tools, loop guard
│       ├── lc-server/                # (R2) Loopback HTTP/1.1 + SSE daemon, HMAC-SHA256 JWT, RBAC routes
│       └── lc-cli/                   # (R3) Thin static CLI speaking stream-json to lc-server
├── contracts/                        # SINGLE SOURCE OF TRUTH (Rust <-> Python <-> TypeScript)
│   ├── README.md
│   ├── events/                       # stream_event.schema.json (Draft 2020-12)
│   └── workers/                      # worker_rpc.schema.json (Draft 2020-12)
├── backend/                          # Specialist Python workers (v0.1.0 control-plane stubs retained until R2 parity)
│   ├── worker_runner.py              # (R3) JSON stdin/stdout RPC dispatcher matching worker_rpc.schema.json
│   ├── __init__.py
│   ├── main.py                       # Entrypoint & AppContext wiring (config, logger, tracer, router)
│   ├── core/                         # Shared infrastructure (config, errors, logging, debug tracing)
│   │   ├── config.py                 # Loads hardware profiles & validates loopback/internal URLs
│   │   ├── debug.py                  # DebugTracer, DebugSpan, trace_span() ring buffer
│   │   ├── errors.py                 # Typed domain exceptions (ConfigurationError, SovereigntyViolationError, ...)
│   │   └── logging.py                # Structured JSON logging with trace_id correlation
│   ├── shared/                       # Shared enums (ModelRole, HardwareBackend, SwapPolicy, ...) & helpers
│   ├── models/                       # VRAM-aware role-based local model router & adapters
│   │   ├── router.py                 # ModelRouter (single_active_heavy swap lock vs concurrent_resident)
│   │   └── adapters/                 # OllamaAdapter (Metal/GBNF) & VLLMAdapter (CUDA/APC/XGrammar)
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
│       ├── store/                    # Sessions, tasks, model badges, artifacts
│       ├── routes/                   # Role-gated routes
│       └── utils/                    # Pure display & SHA-256 helpers
├── config/
│   ├── models.yaml                   # Top-level hardware detection & profile index
│   ├── policy.yaml                   # Deny-first rules & RBAC capability matrix
│   ├── profiles/                     # metal-24gb.yaml, cuda-24gb.yaml, cuda-48gb.yaml, cuda-80gb.yaml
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

## 3. Coding Agents vs. Product Runtime

| Layer | Lives In | Purpose |
| :--- | :--- | :--- |
| **Coding-agent swarm & auto-effort routing** | `.agents/swarm-routing.yaml`, `.agents/ROUTING.md`, `AGENTS.md` | Governs **Antigravity**, **Codex CLI**, and **Claude Code** when running parallel sub-agents (`low` vs `medium` effort + model switching + escalation). |
| **Product local LLM routing** | `backend/models/router.py`, `config/profiles/*.yaml` | Governs **LocalCodex's** own open-weight models (`planner`, `coder`, `vision`, `fast`, `embedder`) and VRAM swap policy (`single_active_heavy` vs `concurrent_resident`). |

---

## 4. Step-by-Step Debugging Checklist

1. **Follow `trace_id`:** Check structured JSON logs (`backend/core/logging.py`) for the failing request's `trace_id` and `task_id`.
2. **Inspect `DebugTracer` Spans:** Call `tracer.to_list()` in `backend/core/debug.py` to view nested `DebugSpan` timings (`parent_span_id`, `duration_ms`, `status`, `error`).
3. **Check `ModelRouter.status()`:** Inspect `swap_count`, `loaded_heavy_models`, `active_model_ids`, and `registered_adapters`.
4. **Verify Sovereignty Gates:** Run `python scripts/verify_no_egress.py` and `python scripts/verify_no_secrets.py`.
5. **Run Unit Tests Offline:** `python -m unittest discover -s testing/backend/unit -v`.

---

## 5. Extending LocalCodex Safely

### Adding a New Backend Feature Module
1. Create `backend/<new_module>/` with the 5 standard files (`__init__.py`, `schemas.py`, `repository.py`, `service.py`, `api.py`).
2. Keep `schemas.py` pure stdlib `@dataclass(slots=True)` and inject `repository` + `logger` into `<Module>Service`.
3. Add unit tests in `testing/backend/unit/` using an in-memory fake repository, then wire routes in `backend/main.py` and `config/policy.yaml`.

### Adding a New Open-Weight Model (Zero App Code Changes)
1. Pre-load weights locally (GGUF/MLX for Ollama or AWQ/FP8 for vLLM — never pull at runtime).
2. Update the target role entry in `config/profiles/<profile>.yaml`.
3. Run `python -m unittest discover -s testing/backend/unit -v` and `python -m backend.main`.
