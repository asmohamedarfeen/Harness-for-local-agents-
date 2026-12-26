# Enterprise RAG Chat & Massive-Document KB — E2E Plan (`v3.1.0` → `v4.0.0`)

- **Branch:** `feature/enterprise-rag-chat` (branched from `main` at `v3.0.1`)
- **Problem Statement:** MRPL PS **26117** — *Sovereign On-Premise Agentic AI Workbench using Open-Weight Multimodal LLMs for Confidential Industrial Work*
- **Execution Mode:** Specialized parallel subagents (medium effort, disjoint file ownership), strict verify → fix → re-verify gate after every phase, real BrowserOS Neo E2E verification before release.
- **Sovereignty Invariant:** Zero external API calls, zero CDN/font dependencies, zero hardcoded secrets, zero `--no-verify` hook bypasses.

## Locked Decisions
1. **Default Storage:** SQLite FTS5 + packed binary `float32` BLOB vectors (zero extra setup, handles thousands of docs / 50k+ chunks locally), plus optional `pgvector` adapter (`LC_RAG_BACKEND=pgvector`) aligned with `db/schema/pgvector_v1.sql`.
2. **RBAC Classification:** `public` / `internal` / `confidential` / `restricted` + `department` tags enforced server-side before RRF scoring (`admin` = all, `engineer` = `public`/`internal`/`confidential` + allowed, `reviewer` = read-only on `public`/`internal` + explicitly allowed; never `restricted`).
3. **Default Chat Grounding:** `use_kb` ON by default when KB contains indexed documents, with 1-click composer toggle and optional department/document scope filter.
4. **Citations & Proof:** Inline clickable `[filename · p.X]` chips opening a slide-over source drawer with exact chunk text, equipment tags, classification badge, and SHA-256 seal.

## Phases & Gates

| Phase | Target Version | Scope | Key Files | Verification Gate |
| :--- | :--- | :--- | :--- | :--- |
| **Phase 1** | `v3.1.0` | Scalable RAG engine (FTS5, float32 BLOB, SHA-256 dedup, RBAC, `ingest_jobs` table, `pgvector` adapter) | `backend/rag/store.py`, `schemas.py`, `pgvector_store.py`, `service.py`, `testing/backend/unit/test_rag_scale_rbac.py` | Unit tests + 5,000-chunk latency benchmark + egress/secrets checks |
| **Phase 2** | `v3.2.0` | Wire `kb.search` & `kb.get_doc` into Agent Mode + auto-RAG grounding & `kb_citations` SSE into Chat Mode | `rust_daemon/crates/lc-server/src/agent.rs`, `routes.rs`, `lib.rs`, `testing/backend/api/test_api_contracts.py` | `cargo test --workspace` + live HTTP RBAC/SSE contract tests |
| **Phase 3** | `v3.3.0` | Bulk folder/batch ingestion, OCR escalation bridge, persisted `ingest_jobs`, KB REST endpoints | `backend/rag/ingest_queue.py`, `backend/rag/service.py`, `rust_daemon/crates/lc-server/src/routes.rs`, `testing/backend/unit/test_rag_ingest.py` | Multi-format industrial corpus ingest + re-ingest dedup + API tests |
| **Phase 4** | `v3.4.0` | Workbench KB Grounding toggle, inline citation chips, `CitationDrawer`, `RunTracePanel` KB hits, enterprise KnowledgePage | `frontend/src/components/CitationDrawer.tsx`, `RunTracePanel.tsx`, `WorkbenchPage.tsx`, `KnowledgePage.tsx`, `services/api.ts`, `types/api.ts` | `tsc --noEmit` + `vite build` + `test_frontend_offline.py` |
| **Phase 5** | `v3.5.0` | Full E2E verification & fix loop in **BrowserOS Neo** across auth, RBAC, bulk ingest, RAG chat, Agent hero flow, and sovereignty proof | Live app (`127.0.0.1:8080` / built UI) + targeted bug fixes | Real screenshots + 0 console errors + `external_calls: 0` + valid audit hash chain |
| **Phase 6** | `v4.0.0` | Full test sweep, hook trust, docs sync, SemVer ledger & release tag | `VERSION`, `CHANGELOG.md`, `README.md`, `docs/RUN_LOCAL.md` | All gates green + annotated tag `v4.0.0` |

## Rollback Safety
- Clean branch `feature/enterprise-rag-chat` — `main` remains untouched at `v3.0.1` until release.
- Untracked user files (`frontend/tsconfig.tsbuildinfo`, `test.html`) are never modified or staged.
- Each phase commits with Conventional Commits after passing all checks.
