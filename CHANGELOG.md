# Changelog

All notable changes to **LocalCodex (Sovereign On-Premise Agentic AI Workbench — PS 26117)** will be documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [4.3.1] - 2026-12-30

### Fixed
- **Cold-Start SQLite Migration Race (`backend/rag/store.py`):** `_ensure_columns()` now tolerates concurrent `OperationalError: duplicate column name` races when parallel Knowledge Page workers initialize a brand-new database simultaneously (caught live via BrowserOS neo MCP).
- **Dynamic Daemon Version (`rust_daemon/crates/lc-server/src/routes.rs`):** `/api/health` now reads `VERSION` at compile time (`include_str!("../../../../VERSION").trim()`) instead of hardcoded `"0.3.0"`.
- **Single-Active-Heavy VRAM Caption (`frontend/src/pages/ModelsPage.tsx`):** Shows `swapped · single active heavy` instead of red `+X.X GB over` when previewing non-resident profiles under `swap_policy: single_active_heavy`.

## [4.3.0] - 2026-12-30

### Added
- **Zero-Silent-Fallback RAG & ML Optimizations:**
  - Single-probe circuit breaker on `fetch_local_embeddings_batch` (`backend/rag/store.py`) eliminating the 99-call retry storm during Ollama/vLLM outages; legacy `/api/embeddings` fallback probes once first.
  - Explicit `degraded_files` / `degraded_docs` / `ingest_status = "indexed_degraded_bm25"` tracking in `backend/rag/ingest_queue.py` whenever `embed=True` and embedding fails (`embedded == False`).
  - Pure-stdlib deterministic ML cross-feature reranker (`rerank_hits` in `backend/rag/service.py`) combining normalized RRF, term coverage, exact tag boundary match, phrase/bigram proximity, and OCR quality weighting (`enable_rerank=True` default).
  - Post-generation claim-to-citation verifier (`verify_citations` action in `backend/rag/service.py` + `kb.verify_citations` and `kb.overview` in `lc-agent/src/tools.rs`) returning `{verified, citation_validity_rate, invalid_citations, unsupported_claims}`.
  - SQL-only `rag_health` action (`backend/rag/store.py` / `service.py`) exposed via unlocked `GET /api/kb/health` in `lc-server` (`routes.rs`) plus **RAG Health** strip and **Backfill Embeddings** button in `KnowledgePage.tsx`.
  - Unit test suite `testing/backend/unit/test_rag_v43_antifallback.py` (21 tests).

### Fixed
- **Live Chat Silent Fallback (`rust_daemon/crates/lc-server/src/routes.rs`):** Wired `WorkerProfileBindings` through `inject_worker_args` for both `rag.kb_overview` and `rag.hybrid_search` in live chat (eliminating silent `768d` fallback on CUDA `1024d` `bge-m3`); emitted `low_confidence`, `abstention_reason`, `skipped_dim_mismatch`, and `skipped_model_mismatch` on SSE `kb_citations`; appended strict `KB_ABSTENTION_INSTRUCTION` refusal prompt when `low_confidence || search_mode == "unavailable"`; preserved full OCR/RAG provenance inside `format_kb_context_block`; passed calibrated `min_cosine=0.15`, `min_bm25=1.5`, `rrf_k=60`, `enable_rerank=true` in `build_kb_search_args`.
- **Domain-Neutral Grounding Prompt:** Replaced hardcoded `"Insurance."` / `"Insurance & Legal."` text in `KB_GROUNDING_SYSTEM_PROMPT` with configurable `LC_KB_DOMAIN_LABEL` (default `"Local Knowledge Base"`).
- **OCR Quarantine & Extraction Integrity:** `ingest_folder` now enforces OCR quarantine (`review_status in ("quarantined", "rejected")` held instead of silently indexed) and forwards profile OCR/VLM models; stdlib `FlateDecode` PDF fallback joins pages with `\f` and surfaces `extract_engine`; `unpack_vector` guards `math.isfinite`; `_chunk_multipage_text` preserves `tile_segments` on multi-page `\f` docs.
- **Cosine Floor & Tightened Abstention:** `hybrid_search` excludes `sim < min_cosine` (0.15) noise from `vector_ids` and requires `best_cosine >= min_cosine` OR `best_bm25 >= min_bm25` (1.5) before clearing `low_confidence`.
- **PgVector RBAC Pre-Filter:** `PgVectorStore` now filters `allowed_roles` inside SQL `WHERE` before `LIMIT` (eliminating post-filter starvation).
- **Frontend Surveillance Blind Spots:** Removed hardcoded `"768d"` badge in `KnowledgePage.tsx` (displays real dim/model or `"BM25 only"`); removed duplicate RAG health JSX block caught during verification; surfaced `low_confidence`, `abstention_reason`, and mismatch badges in `WorkbenchPage.tsx`.

## [4.2.0] - 2026-12-30

### Added
- **Sovereign Production OCR Pipeline & Human Review Loop:**
  - `backend/ocr/repository.py` (`SqliteOcrRepository`): WAL-mode SQLite schema (`ocr_blobs`, `ocr_documents`, `ocr_pages`, `ocr_jobs`) with content-addressed SHA-256 original blob storage under `data/ocr_blobs/`, deduplication, quarantine queue, and RBAC-gated `submit_page_correction` (`admin`/`engineer` only; re-validates quality/tags before approval).
  - `backend/shared/ocr_constants.py`: single source of truth for unified MRPL 5-letter equipment tag regex (`\b[A-Z]{2,5}-\d{2,4}[A-Z]?\b`), `MAX_UPLOAD_BYTES` (50 MB), `MAX_INDEXED_TEXT_CHARS` (200k), `DEFAULT_OCR_DPI` (250), `DEFAULT_QUALITY_THRESHOLD` (0.80), `DEFAULT_MAX_TILES` (24), and `CLASSIFICATION_TIERS`.
  - Bounded async Rust OCR job runner & 6 unlocked `/api/ocr/*` routes in `lc-server` (`POST /api/ocr/jobs` `202`, `GET /api/ocr/jobs/:id`, `GET /api/ocr/docs/:id`, `GET /api/ocr/review-queue`, `POST /api/ocr/docs/:id/pages/:page_no/correct`, `POST /api/ocr/docs/:id/index`) reusing `cancel_flags` and enforcing `single_active_heavy` slot guards.
  - `ModelRole::Ocr` and `ModelRole::Heavy` in `lc-router` with explicit `ocr`/`is_heavy` entries across all 5 hardware profiles (`metal-24gb`, `cuda-8gb`, `cuda-24gb`, `cuda-48gb`, `cuda-80gb`), plus `embedding_model`/`embedding_dim` parity notes in `db/schema/pgvector_v1.sql` and `db/README.md`.
  - Offline **Human Review Queue** tab, async OCR job polling/cancel, truncation warning banners, **Index With Provenance**, and `MAX_CLIENT_UPLOAD_BYTES` (50 MB) checks in `OcrPage.tsx` and `KnowledgePage.tsx`.
  - Pure-stdlib offline golden eval harness (`testing/eval/golden_ocr_eval.py` + `fixtures/synthetic_mrpl_eval.json` + `README.md`) measuring CER, WER, tag recall/precision, table header retention, `recall@5`, abstention accuracy, escalation rate, and `external_calls == 0`, plus `testing/backend/unit/test_ocr_pipeline_e2e.py`, `test_ocr_repository.py`, `test_rag_senior_hardening.py`, and `test_ocr_constants.py`.
- **Senior RAG Production Hardening (`backend/rag/`):**
  - Table-aware contextual chunking (no mid-row splits, repeated Markdown table headers + separator rows, consecutive heading preservation via `section_path`, prose overlap, `\f` multi-page `index_file` preservation, tile-segment attribution).
  - Embedding space isolation (`embedding_model` + `embedding_dim` filtering in `hybrid_search`), `math.isfinite`/zero-norm vector guards, `backfill_embeddings` action, OpenAI-compatible `/v1/embeddings` support alongside Ollama `/api/embed` retry/backoff, and `skip_if_unchanged` re-embedding for `embedded=0` or drifted models.
  - SQLite WAL mode, cached FTS5 availability check, SQL `COUNT`/`SUM` stats, fail-closed RBAC pre-filtering before `LIMIT`, single-digit refinery unit IDs (`"Train 1"`, `"Unit 2"`), case-insensitive word-boundary tag boost (`PSV-10` != `PSV-101`), calibrated `low_confidence` abstention, hard refusal of `quarantined`/`rejected` pages, and atomic stale-chunk purge on re-OCR/correction.
- **Vision & Multi-Agent Plan Docs:**
  - `docs/plans/2026-12-30-production-ocr-pipeline-vision-and-design.md`
  - `docs/plans/2026-12-30-production-ocr-pipeline-plan.md`

### Fixed
- **Rust Daemon Global Deadlock & Body Cap (`lc-server`):** Unlocked `state.lock()` around `spawn_python_worker_command` with threaded stdin, bounded stdout/stderr, subprocess timeout (`504`), and `cancel_flag` kill (`409`); raised HTTP body limit from 12 MiB to **70 MiB** returning `413 Payload Too Large`.
- **Fail-Closed OCR QA & Keep-Best Escalation:** `backend/worker_runner.py` now defaults `qa_verified = False` when `worker == "ocr"` omits it; `_extract_image_with_escalation` retries transient errors (`max_retries=2`) and prevents lower-scoring VLM output from overwriting better cheap OCR; native-text PDF extraction runs first before OCR; `max_pages=0` processes all pages with explicit `truncated` flag.
- **Audit & Egress Integrity:** Fixed `AuditPage.tsx` reading `timestamp_ms` (fallback `timestamp`); surfaced `AppState::audit_write_error` instead of silent `eprintln!`; recorded `egress.record_local_allowed()` and OCR telemetry in `audit_events`; fixed Windows `.exe` binary path in `testing/backend/api/test_api_contracts.py`.

### Security
- Enforced HEIC/WebP/PDF/PNG/JPEG/TIFF magic-byte validation automatically in `extract_document` and `inspect_pdf`.
- Injected server JWT `user_role` into all workers (`ocr`, `rag`, `deliverables`, `sandbox`) and profile-resolved models into `ocr` and `rag`; mapped mutating KB/OCR actions (`kb.write`, `kb.delete`, `kb.clear`, `ocr.correct_page`) to `Decision::Ask` (`409 approval_required` unless explicitly confirmed) for `admin`/`engineer` and `Decision::Deny` for `reviewer`/`plan`; added `classification_tiers` in `config/policy.yaml`.

## [4.1.0] - 2026-12-27

### Added
- **KB Native Folder Picker (`POST /api/kb/pick-folder`):** Replaced typed path input in Knowledge → Bulk Folder Ingest with a native OS folder chooser (**Choose Folder** / **Change** + clear button) reusing `pick_folder_native_with_prompt()` without overwriting the active workspace.
- **Admin-Only Clear Knowledge Base (`DELETE /api/kb`):** Added transactional `clear_knowledge_base(include_jobs=True)` in `backend/rag/store.py`, `clear_kb` action in `backend/rag/service.py` (admin-only), `DELETE /api/kb` route with `kb_cleared` audit event in `routes.rs`, and **Clear KB** button + inline two-step confirmation bar in `KnowledgePage.tsx`.
- **Deterministic Full-Corpus KB Analytics Engine (`backend/rag/analytics.py`):** Added `analyze_knowledge_base()` (`action == "kb_analytics"`) scanning all RBAC-accessible documents in ~159 ms, assigning mutually exclusive categories summing strictly to `total_documents`, extracting real metadata (`insurer`, `policy_number`, `vehicle_reg`, `period`, `financial_year`, `sum_insured`), and surfacing unindexed `.zip` archive warnings.
- **Corpus-Aware KB Reasoning & Real `<think>` Traces:**
  - Added `kb_overview` action in `backend/rag/store.py` / `service.py` computing live RBAC-filtered folder taxonomy and compact `summary_text`.
  - Enabled `think: true` on `planner` (`qwen3.5:9b`) in `config/profiles/metal-24gb.yaml`; streamed Ollama `"thinking"` deltas wrapped as `<think>...</think>` in `routes.rs` and `agent.rs`.
  - Added `KB_GROUNDING_SYSTEM_PROMPT`, `is_kb_meta_query()`, `[KB_OVERVIEW]` injection, `top_k` bumped to `12` (meta) / `10` (standard), and `[KB_CONTEXT]` cap raised from `6,000` to `18,000` chars.
  - Added `kb.overview`, `kb.list_docs`, and `kb.analytics` tools to Agent Mode (`agent.rs`), pre-injected `[KB_OVERVIEW]` when `use_kb=true`, and added hard research/accuracy/zero-CDN guardrails in `AGENT_SYSTEM_PROMPT`.
- **Structured Failure Reasons & Remediation UI:** Added `classify_ingest_error()` (9 reason codes with labels/hints), automatic legacy DB error enrichment, `error_breakdown` counts, clickable reason filter pills, non-truncated wrapped rows, and remediation hint banner in `KnowledgePage.tsx`.
- **Self-Healing Agent/Stream Retry & Friendly Error UX:**
  - Added `parse_http_response()` (status checks + chunked transfer decoding), 30 s write / 180 s read timeouts, UTF-8 lossy reads, concise JSON `"error"` parsing, and `done_reason` tracking across `agent.rs` and `routes.rs`.
  - Added `call_ollama_chat_with_retry()` (up to 2 retries with `500 ms` / `1500 ms` backoff), automatic `think: false` recovery for thinking-only / empty-content replies, partial-success preservation with saved-file summaries, and `"failed"`/`"error"` flags on `task_completed`.
  - Added `formatRunError()`, collapsible **Technical details** with **Copy**, one-click **Retry** buttons, and amber **Partial progress saved before error** banners in `WorkbenchPage.tsx` and `RunTracePanel.tsx`.
- **Documentation & Audits:**
  - `docs/KB_CHAT_INTELLIGENCE_AUDIT.md`
  - `docs/DEPLOYMENT_SIZING_10_USERS_24x7.md`
  - `docs/plans/2026-12-27-kb-folder-ingest-fix.md`
  - `docs/plans/2026-12-27-kb-chat-intelligence-upgrade.md`
  - `docs/plans/2026-12-27-agent-stream-retry-recovery-plan.md`
  - `docs/plans/2026-12-27-deep-kb-research-and-dashboard-plan.md`
  - `docs/session/session-4.md`

### Fixed
- **PDF Ingestion Failures (30/125 → 125/125 indexed, 0 failed):**
  - Added multi-engine offline PDF extraction chain in `backend/rag/extractors.py` (`pymupdf` with empty-password auth → `pypdf` → `pdftotext` → stdlib fallback) recovering 18 owner-encrypted/modern PDFs.
  - Scanned first 1,024 bytes for `%PDF-` (PDF spec §7.5.2) in `backend/rag/extractors.py` and `backend/ocr/service.py`, recovering 4 portal-preamble PDFs.
  - Raised `MAX_FILE_BYTES` from `25 MB` to `50 MB` in `backend/rag/ingest_queue.py`, recovering the 36.35 MB SLP Petition.
  - Defaulted `ocrFallback` to `true` in `KnowledgePage.tsx` so scanned/image-only PDFs route through local `glm-ocr:q8_0`.
- **RAG Retrieval Quality:** Added English + meta-query `STOPWORDS` filtering to FTS5 & BM25 (stopped 72% DB flooding), whitespace/hash chunk deduplication, per-document diversity cap (`max_per_doc=2`), `source_path`/`folder`/`doc_type` hit metadata, and oversize block splitting in `chunk_document()`.
- **Frontend Grounding Hygiene:** Separated cited sources (green dot) vs collapsible `Retrieved (N) for context` (gray dot), fixed misleading Direct Chat trace labels in `RunTracePanel.tsx`, and stopped sending stale `kb_department` when `useKb` is disabled.

## [4.0.0] - 2026-12-26

### Added
- **Enterprise RAG Chat & Massive-Document Knowledge Base (`v3.1.0` → `v4.0.0`, MRPL PS 26117):**
  - **Phase 1 (`v3.1.0`) — Scalable RAG Engine & Fail-Closed RBAC:**
    - Upgraded `backend/rag/store.py` with idempotent SQLite schema migration, runtime-probed **FTS5** lexical search (`document_chunks_fts`, safe hyphenated query sanitizer), packed binary `float32` BLOB vectors (`embedding_blob`), SHA-256 `skip_if_unchanged` deduplication, batch loopback Ollama embeddings (`/api/embed` + `/api/embeddings` fallback), and `ingest_jobs` ledger.
    - Enforced fail-closed 4-tier classification (`public` / `internal` / `confidential` / `restricted`) + `department` + `allowed_roles` RBAC before RRF scoring (unknown classifications fail closed to `restricted`; corrupt `allowed_roles_json` fails closed to `[]`).
    - Added optional PostgreSQL 16 + `pgvector` HNSW adapter (`backend/rag/pgvector_store.py`) and synced `db/schema/pgvector_v1.sql` metadata columns/indexes.
    - Verified **5,000-chunk FTS5 RBAC query latency: 3–8 ms** (`testing/backend/unit/test_rag_scale_rbac.py`).
  - **Phase 2 (`v3.2.0`) — Chat & Agent RAG Integration (`lc-server`):**
    - Wired `kb.search` and `kb.get_doc` tools into `rust_daemon/crates/lc-server/src/agent.rs` with allowlist RBAC sanitization (server-injected `"user_role"` placed FIRST to prevent first-key-wins spoofing) and `kb_citations` SSE emission.
    - Wired `use_kb` (default `true`), `department` / `document_ids`, compact `[KB_CONTEXT]` prompt injection, and `kb_citations` SSE into `POST /api/chat/stream` (`routes.rs`).
    - Added shared `run_python_worker` with Windows `python3` → `python` fallback and durable `state.append_audit(...)` logging.
  - **Phase 3 (`v3.3.0`) — Bulk Folder Ingestion, OCR Bridge & `/api/kb/*` REST API:**
    - Added `backend/rag/ingest_queue.py` (recursive folder scan, noisy-dir & symlink-escape guards, deterministic relative-path IDs, form-feed page splitting, optional OCR fallback for scanned PDFs/images, SHA-256 dedup, persisted `ingest_jobs` ledger).
    - Exposed RBAC-protected REST endpoints in `routes.rs`: `GET /api/kb/documents`, `DELETE /api/kb/documents/{id}`, `GET /api/kb/documents/{id}/chunk/{chunk_id}`, `POST /api/kb/ingest-folder`, `GET /api/kb/jobs`, and `GET /api/kb/stats`.
  - **Phase 4 (`v3.4.0`) — Grounding UX, `CitationDrawer` & Enterprise Knowledge Page:**
    - Added `frontend/src/components/CitationDrawer.tsx` (portal slide-over, safe JSX term highlighting, equipment tags, RRF/BM25/vector scores, Carbon Obsidian SHA-256 `PROVENANCE` seal).
    - Upgraded `WorkbenchPage.tsx` (`KB` toggle pill, department filter, inline clickable `[filename · p.X]` citation chips, mutually exclusive right drawers) and `RunTracePanel.tsx` (`KB HITS` live section).
    - Upgraded `KnowledgePage.tsx` (header `FTS5 Indexed` telemetry, Bulk Folder Ingest card + live jobs strip with dedup counters, Dept/Class badge columns, filter bar, server-side pagination, clickable `CitationDrawer` hits).
  - **Phase 5 (`v3.5.0`) — BrowserOS Neo E2E Verification & Fix Sweep:**
    - Fixed `page_no` vs `page` JSON key in `routes.rs::format_kb_context_block` (`p.1` instead of `p.?`).
    - Fixed cold-start `nomic-embed-text` embedding timeout (`10s` → `25s`) in `backend/rag/store.py`.
    - Fixed `KnowledgePage.tsx` to immediately refresh docs/stats on completed bulk ingest and display `FTS5 …` while loading.
    - Clarified `kb.search` prompt guidance in `agent.rs` so the LLM omits `department` unless explicitly asked.
    - Modernized `testing/frontend/unit/test_frontend_offline.py` for React/TSX (`*.ts`, `*.tsx`, zero `innerHTML`/`dangerouslySetInnerHTML`, zero external URLs).
  - **Verification:** `103/103` Rust workspace tests (0 warnings), `42/42` Python tests, `vite build` clean, live RBAC isolation verified (`admin` 5/5, `engineer` 4/5, `reviewer` 4/5 + `DELETE 403`), live Sovereignty Compliance Report (`zero_egress: true`, `external_calls: 0`, `audit_chain_valid: true`).

## [3.0.1] - 2026-12-26

### Fixed
- **Workspace & Folder Opening (`bugfix/open-folder`):**
  - Fixed Windows native folder picker in `lc-server` (`pick_folder_native()`): added `CREATE_NO_WINDOW`, properly shown/activated owner form, and process timeout cleanup (`wait_child_with_timeout`) so `powershell.exe` never hangs invisibly or orphans.
  - Added `can_undo_count` to `POST /api/workspace` response for consistent `WorkspaceInfo` contract.
  - Added `GET /api/workspace/browse` (`handle_browse_folders`) for instant in-app local directory browsing (quick locations, drives, parent navigation, subfolder listing).
  - Updated `WorkbenchPage` **Open Folder** button to open the workspace drawer immediately (no 15s/60s hang), with `Native Picker`, in-app local folder browser, and manual path input all accessible in one place, plus `AbortController` timeout cleanup in `pickWorkspaceFolder`.

## [3.0.0] - 2026-12-26

### Added
- **Phase 3 — Stage 5 (`P3.5`): Packaging, API/E2E Tests, Docs Sync & `v3.0.0` Release:**
  - Updated `scripts/start_local.sh` and `scripts/start_local.ps1` to read `VERSION` dynamically, auto-rebuild stale `frontend/dist` (or `--rebuild` / `-Rebuild`), support `--dev-auth` / `-DevAuth` (`LC_DEV_AUTH=0` default), and re-signed `.agents/hook-trust.sha256`.
  - Added air-gapped Dockerfiles (`deploy/docker/lc-server.Dockerfile`, `frontend.Dockerfile`, `sandbox.Dockerfile`) and loopback Nginx SSE proxy config (`deploy/nginx/default.conf`).
  - Added real HTTP API contract test suite (`testing/backend/api/test_api_contracts.py`) verifying hardened auth, RBAC role binding, logout `jti` revocation, and audit JSONL restart persistence against the compiled `lc-server` binary.
  - Added Playwright E2E smoke spec (`testing/frontend/e2e/smoke.spec.mjs`) and offline run guide (`testing/frontend/e2e/README.md`).
  - Rewrote `README.md` completely for `v3.0.0`, updated `docs/RUN_LOCAL.md`, and added `docs/CUDA_VERIFICATION.md` benchmark checklist for RTX 4060 (`cuda-8gb`) and Linux `vLLM V1` (`cuda-48gb`/`80gb`).

### Phase 3 Release Summary (`v2.4.0` → `v3.0.0`)
- **`v2.5.0` (`P3.1`):** Salted PBKDF2-HMAC-SHA256 local auth, revocable JWT `jti`, `LC_DEV_AUTH=0` default, persistent fail-closed `data/audit/audit.jsonl`.
- **`v2.6.0` (`P3.2`):** Real Docker `--network none` sandbox execution (optional `runsc` gVisor, non-root `65534:65534`), hardened AST bypass checks, honest `isolation_mode` UI pill, and `.shadow_git/` rollback.
- **`v2.7.0` (`P3.3`):** Cross-platform HEIC conversion, streaming multi-page PDF OCR, real `Pillow` overlapping P&ID tile cropping (`max_tiles=24`), automatic VLM escalation (`glm-ocr:q8_0` → `qwen3.5:9b`), and PDF provenance UI.
- **`v2.8.0` (`P3.4`):** Corporate deliverable templates (`config/templates/*.json`), honest headless LibreOffice QA (`libreoffice_verified` vs `structural_only`), and `Verify QA` UI panel.
- **`v3.0.0` (`P3.5`):** Dynamic launchers, air-gapped Dockerfiles, real HTTP API contract tests, Playwright smoke spec, full `README.md` / `RUN_LOCAL.md` sync, and `CUDA_VERIFICATION.md`.

## [2.8.0] - 2026-12-26

### Added
- **Phase 3 — Stage 4 (`P3.4`): LibreOffice QA & Corporate Templates (`v2.8.0`):**
  - Added corporate metadata templates in `config/templates/`: `approval_note.json`, `engineering_sheet.json`, and `board_deck.json` (`CONFIDENTIAL — ON-PREMISE ONLY`).
  - Added `load_deliverable_template()`, `verify_deliverable_qa()` (isolated temp LibreOffice profile, scrubbed offline env, `.xlsx` formula recalc, `.docx`/`.pptx` PDF `%PDF-` check, honest `qa_mode: "structural_only"` fallback when `soffice` is absent), and `"verify_qa"` dispatch action in `backend/deliverables/service.py`.
  - Implemented `DeliverableService.verify_with_libreoffice()` returning `QaVerificationReport`.
  - Appended classification footer from template in `build_docx_approval_note()`.
  - Updated `frontend/src/pages/SandboxPage.tsx` with honest `LibreOffice Verified` / `XML Structure Only` badge, `Verify QA` button, and Carbon Obsidian `QA VERIFICATION` JSON panel.
  - **19/19** tests passing in `testing/backend/unit/test_sandbox_deliverables.py`.

## [2.7.0] - 2026-12-26

### Added
- **Phase 3 — Stage 3 (`P3.3`): Multi-Page PDF & Tiled P&ID OCR Pipeline (`v2.7.0`):**
  - Added cross-platform `convert_heic_to_png_bytes()` (`/usr/bin/sips` → `magick` → `heif-convert`) in `backend/ocr/service.py`.
  - Added pure-stdlib `estimate_ocr_quality()` and loopback-validated `call_local_ollama_vision()`.
  - Upgraded `extract_document` with automatic low-confidence VLM escalation (`glm-ocr:q8_0` → `qwen3.5:9b`, marking `engine: "vlm-escalated"`).
  - Implemented `OcrService.build_pid_tiles()` with `max_tiles` OOM guard (`24`) and real `Pillow` overlapping PNG tile cropping.
  - Implemented streaming multi-page `inspect_pdf` / `OcrService.inspect_document()` (1 page at a time via `pypdfium2` or `pdftoppm`, immediate temp PNG cleanup, cross-page tag deduplication).
  - Upgraded `frontend/src/pages/OcrPage.tsx` and `types/api.ts` for `.pdf` uploads, per-page selector/provenance badges (`digital` / `glm-ocr` / `vlm-escalated`), quality pills, and combined **"Index into Knowledge Base"**.
  - **19/19** tests passing in `testing/backend/unit/test_ocr_rag.py`.

## [2.6.0] - 2026-12-26

### Added
- **Phase 3 — Stage 2 (`P3.2`): Real Docker `--network none` Sandbox & `.shadow_git/` Rollback (`v2.6.0`):**
  - Added cached `detect_docker_runtime()` (checks `docker info`, honors `LC_DOCKER_RUNTIME=runsc` for gVisor and `LC_DOCKER_SANDBOX_IMAGE`) in `backend/sandbox/service.py`.
  - Updated `build_docker_sandbox_cmd()` with optional `--runtime` and non-root `--user 65534:65534` alongside `--network none --cap-drop ALL --read-only --security-opt no-new-privileges`.
  - Hardened `check_script_safety()` against dynamic bypasses (`eval`, `exec`, `compile`, `getattr`, `setattr`, `delattr`, `globals`, `locals`, `vars`, `__import__`, `open`).
  - Updated `run_python_calc()` to execute in Docker when available and image exists (or `LC_USE_DOCKER_SANDBOX=1`), report explicit `isolation_mode` (`"docker_isolated"` | `"subprocess_restricted"` | `"blocked"`), and fail closed when `LC_ALLOW_SUBPROCESS_SANDBOX=0`.
  - Implemented isolated `SandboxService.create_checkpoint()` and `rollback_checkpoint()` using `GIT_DIR=<workspace>/.shadow_git` and `GIT_WORK_TREE=<workspace>` without touching user `.git/`.
  - Extended `dispatch_sandbox_action()` with `runtime_status`, `create_checkpoint`, and `rollback_checkpoint`.
  - Wired live honest `isolation_mode` status pill into `frontend/src/pages/SandboxPage.tsx` (`Docker · --network none` vs amber `Subprocess Restricted · AST` vs `Blocked by Policy`) and added `SandboxIsolationMode` / `SandboxRuntimeStatus` types in `frontend/src/types/api.ts`.
  - **15/15** tests passing in `testing/backend/unit/test_sandbox_deliverables.py`.

## [2.5.0] - 2026-12-26

### Added
- **Phase 3 — Stage 1 (`P3.1`): Hardened Auth & Persistent Audit Chain (`v2.5.0`):**
  - Added pure-Rust `std` **PBKDF2-HMAC-SHA256** (100,000 iterations, random 16-byte OS salt, constant-time compare), `UserStore` (`data/auth/users.json`, atomic `.tmp` → `rename`), and `RevocationList` (`data/auth/revoked_jtis.json`) in `rust_daemon/crates/lc-server/src/auth.rs`.
  - Extended `JwtClaims` with `jti` (`issue_jwt` auto-generates random 16-byte hex `jti`); `require_auth` now rejects revoked tokens with `401`.
  - Changed `lc-server` default auth mode to **`LC_DEV_AUTH=0`** (password required, caller-supplied `role` ignored, server-bound role enforced). Initial admin bootstrap via `LC_ADMIN_USER` / `LC_ADMIN_PASSWORD`. Explicit `LC_DEV_AUTH=1` enables quick role pills for local dev.
  - Added `POST /api/auth/logout`, `GET /api/auth/me`, and `POST /api/auth/users` (`admin`-only); exposed `dev_auth`, `audit_persisted`, and `audit_count` on `GET /api/health`.
  - Added `AuditChain::load_or_create`, `append_single_to_file` (`flush` + `sync_all`), and `append_persisted` in `rust_daemon/crates/lc-audit/src/lib.rs`, wired into `AppState::with_stage1_storage` (`data/audit/audit.jsonl`) with fail-closed startup verification.
  - Updated `LoginPage.tsx` (password form + conditional dev quick pills), `AppLayout.tsx` (server-side logout revocation), `AuditPage.tsx` (`Persisted · JSONL` badge), `api.ts`, and `types/api.ts`.
  - Added **10 new Rust tests** (3 in `lc-audit`, 7 in `lc-server` including end-to-end restart survival and 1-byte tamper fail-closed verification); **84/84 Rust workspace tests passing**.

## [2.4.0] - 2026-12-25

### Added
- **Full-Stack Sovereign Memory Management (`v2.4.0`):**
  - Added pure-Rust `std` persistent memory engine (`rust_daemon/crates/lc-server/src/memory.rs`) with atomic disk writes (`data/memory/conversations/<safe_id>.json` + `data/memory/facts.json`, Windows-safe `.tmp` → `rename`, strict path-traversal `sanitize_id`, corrupt-file skipping, and zero external crates).
  - Wired `lc_agent::compactor::compact_context` (55% / 70% / 82% 3-tier thresholds) into both `/api/chat/stream` and `/api/agent/run`, deterministically checkpointing dropped Tier 2/3 turns into `summary` and emitting live SSE `memory_status` telemetry.
  - Added cross-session **Pinned Memory Facts** (`[PINNED_MEMORY]`) injected into both chat and agent prompts, plus Agent Mode multi-turn `conversation_id` continuity.
  - Added 10 RBAC-protected REST endpoints (`GET /api/conversations`, `GET /api/conversations/{id}`, `POST .../rename`, `POST .../compact`, `POST .../delete` & `DELETE`, `GET/POST /api/memory/facts`, `POST/DELETE .../facts/{id}`, `GET /api/memory/stats`) with CORS `DELETE` support and `403` read-only enforcement for `Reviewer`.
  - Added `frontend/src/components/MemoryDrawer.tsx` (`Chats` history with search, inline rename, token mini-bar, compact, two-click delete + `Pinned Facts` manager + live disk/token stats footer) and wired reload-safe conversation restore, live **Context Budget** bar, manual `Compact` button, collapsible checkpoint summary banner, and `RunTracePanel` **Context Memory** row into `WorkbenchPage.tsx`.
  - Added 5 unit tests in `memory.rs` + end-to-end RBAC/SSE/persistence test in `lib.rs` (**74/74 workspace tests passing**).

### Fixed
- Refreshed live `Context Budget` and `RunTracePanel` token counts directly from `getConversation` on `task_completed` so new turns reflect accurate post-save token utilization immediately without requiring a page reload.

## [2.3.0] - 2026-12-25

### Added
- **Live Right-Side Execution Trace Panel (`v2.3.0`):**
  - Added `frontend/src/types/trace.ts` with typed `RunTrace`, `RunStage`, `TraceEventEntry`, `RunEgressSnapshot`, `deriveStageLabel`, and streaming-safe `<think>...</think>` parser `splitThinkingContent` (handles multi-block, unclosed streaming, and partial trailing tag prefixes).
  - Added `frontend/src/components/RunTracePanel.tsx` displaying 100% real SSE telemetry: 5-stage live pipeline rail (`Route → Plan → Think → Tools → Stream`), live model/role/VRAM/elapsed meta, 3-cell counters (`Tools`, `Stage Step`, `Tokens`), collapsible Dark Carbon `#0f1115` `THINKING` stream, live `Tools` query timeline with proportional duration bars and expandable JSON args/result, chronological Dark Carbon `PROCESS LOG`, files written, and `egress_snapshot` proof (`0 ext`, local calls, blocked attempts).
  - Integrated right-side split-pane layout (`lg:grid-cols-[minmax(0,1fr)_350px]`) into `frontend/src/pages/WorkbenchPage.tsx`: stays calm and centered on empty state, auto-opens on desktop submit (stays manual toggle via header `Trace` button on `< 1024px` viewports so mobile/tablet threads are never occluded), and lets operators click any assistant turn's `Trace` button to inspect that turn's exact run trace.

## [2.2.0] - 2026-12-25

### Changed
- **Layered Light + Carbon Obsidian (`#0f1115`) Pro UI & Sandbox IDE (`v2.2.0`):**
  - Replaced bloated editorial mockups and verbose filler across all views with a high-craft **Linear / Cursor / Vercel** layered light shell (`#f6f6f7` / `#ffffff` / `#e4e4e7` / `#09090b`) paired with **Carbon Obsidian (`#0f1115`)** IDE, terminal, and JSON inspector surfaces.
  - Rebuilt `SandboxPage.tsx` as a real dark Carbon **Python IDE** with 4 editable file tabs (`script.py`, `asme_shell.py`, `hx_lmtd.py`, `psv_check.py`), pure-JSX syntax highlighter (zero `dangerouslySetInnerHTML`), active-line highlight gutter, split live terminal (`$ python3 -I`), and real status bar (`Python 3.12 · --network none · 2048 MB · 2 vCPU · Ln X, Col Y`).
  - Rebuilt `.docx`, `.xlsx`, and `.pptx` tabs as compact split studios with a **Document Tree inspector**, a **pure-TS recursive-descent `.xlsx` formula evaluator** (zero `eval`), a **Slide Outline Stack**, and a SHA-256 sealed download bar.
  - Streamlined `LoginPage.tsx` to a crisp centered card over a subtle dot-grid backdrop with live `getHealth()` daemon version & profile telemetry.
  - Focused `WorkbenchPage.tsx` on a sleek conversation thread, dark Carbon expandable tool-call traces, elevated floating composer, compact artifact chips, and zero filler prose.
  - Upgraded `OcrPage.tsx` (3-step pipeline, dark Carbon Raw viewer, docked P&ID coordinate HUD, banded Page Router confidence meter), `KnowledgePage.tsx` (command search + score bars), `ModelsPage.tsx` (hover-synced segmented VRAM gauge + mini context bars), and `AuditPage.tsx` (linked SHA-256 chain + dark Carbon Block Inspector).
  - Upgraded `MarkdownRenderer.tsx` fenced code blocks to Carbon Obsidian panels, `AppLayout.tsx` to a crisp `232px` sidebar with `50px` translucent topbar, and refined `Badge.tsx`, `EgressBadge.tsx`, and `CommandPalette.tsx`.

### Fixed
- Kept rightmost `ModelsPage` VRAM axis tick (`24 GB`) on a single line (`whitespace-nowrap`).
- Split touching `⌘K` / `⌘↵` keycap glyphs cleanly across `AppLayout.tsx`, `WorkbenchPage.tsx`, and `SandboxPage.tsx`.
- Trimmed `AuditPage` hash-chain strip window to the latest 8 blocks so the final block and indicator are unclipped.
- Docked the `OcrPage` P&ID coordinate HUD beneath the SVG canvas so edge tile `r3-c4` is never overlapped.

## [2.1.0] - 2026-12-25

### Added
- **Archival Instrument Paper — Editorial Light UI Overhaul (`v2.1.0`):**
  - Expanded token system in `frontend/src/styles/index.css` with WCAG AA warm-paper surfaces (`#f8f7f3`, `#ffffff`, `#f2f0ea`, `#ebe8e0`), mineral spot accents (Veridian, Blueprint Cobalt, Ochre Brass, Oxide Crimson), `.drafting-grid`, `.surface-elevated`, `.input-archival`, `.tab-underline`, custom range slider, and reduced-motion-safe animations.
  - Expanded `Icons.tsx` to 37 uniform 1.5px stroke icons; upgraded `Badge.tsx`, `EgressBadge.tsx` (pulsing air-gap tooltip), `MarkdownRenderer.tsx` (editorial typography, copyable code blocks, hairline inset quotes).
  - Upgraded `AppLayout.tsx` with `#f4f2ec` rail, active Veridian dot, responsive mobile drawer, skip-to-content link, and widened `max-w-[1320px]` canvas for split-pane studios.
  - Redesigned `LoginPage.tsx` as an asymmetric editorial split with a live pure-SVG animated air-gapped architecture loop diagram on `.drafting-grid` and dynamic loopback host readout.
  - Upgraded `WorkbenchPage.tsx` with a toggleable **Session Inspector Drawer**, pure-SVG 4-node phase progress track, **Starter Prompt Shelf**, expandable tool-call step timeline with proportional duration bars, inline two-click Undo confirmation, blueprint dropzone corner brackets, and SHA-256 artifact tray.
  - Upgraded `OcrPage.tsx` with split-pane extraction, clickable Equipment Tag chips, interactive **pure-SVG P&ID tile-overlap canvas** with hover coordinate readout, and aligned **Page Router** confidence threshold slider & meter.
  - Upgraded `SandboxPage.tsx` with line-numbered Python editor (Tab support, preset snippets) and **live HTML/CSS deliverable previews** for `.docx` Approval Note, `.xlsx` Spreadsheet Grid (`formulaCell` defaulted to dedicated `B5` row), and 16:9 `.pptx` Board Deck.
  - Upgraded `KnowledgePage.tsx` with drafting-grid ingestion strip, scaled RAG relevance score bars with safe JSX query-term highlighting, and two-click delete confirmation.
  - Upgraded `ModelsPage.tsx` with a **pure-SVG memory budget allocation bar** derived from active `profile_id` and a precision model residency matrix table.
  - Upgraded `AuditPage.tsx` with an **interactive pure-SVG SHA-256 hash-chain strip**, inline Block Inspector sheet, formatted Sovereignty Compliance Certificate, and decision filter pills.

### Fixed
- Fixed duplicate keyboard shortcut hints in `CommandPalette.tsx` (`Models` → `5`, `Audit` → `6`) and expanded list height so the `SESSION` group header is no longer clipped.
- Fixed SVG label overlap on clipped bottom-row P&ID tiles and misaligned Page Router range slider vs meter bar in `OcrPage.tsx`.
- Fixed `Docker Sandbox` / `EXEC` label spacing and hardcoded `localhost:5173` text in `LoginPage.tsx`.
- Fixed default `.xlsx` formula cell `B4` overwriting `Shell Temp`, `--network none` wrapping, and Slide 02 separator in `SandboxPage.tsx`.
- Eliminated brief blank route/tab transition flash by tightening `.animate-enter` and stagger timing in `index.css`.

## [2.0.0] - 2026-12-25

### Added
- **Phase 2 — Stage 7 (`P2.7`): Packaging & `v2.0.0` Release:**
  - Added one-command offline launchers: `scripts/start_local.sh` (macOS/Linux `metal-24gb`) and `scripts/start_local.ps1` (Windows RTX 4060 8 GB `cuda-8gb`).
  - Updated `docs/RUN_LOCAL.md` with Quick Start one-command launch instructions.
  - Updated `.agents/hook-trust.sha256` manifest covering all scripts.
- **Full Phase 2 Milestone Summary (`v1.2.0` → `v2.0.0`):**
  - Real SSE token streaming, multi-turn conversation memory, cancellation & secure artifact downloads.
  - Autonomous multi-step agent tool loop (`POST /api/agent/run`), collapsible Tool Call Cards & artifact undo.
  - Durable SQLite + 768-dim `nomic-embed-text` vector RAG store + production PostgreSQL/`pgvector` schema.
  - Multimodal OCR & P&ID Studio powered by `glm-ocr:q8_0` with automatic offline HEIC/HEIF → PNG conversion.
  - Full deliverables suite: pure-stdlib `.docx`, `.xlsx`, and `.pptx` builders with QA verification & SHA-256 sealing.
  - SHA-256 sealed Sovereignty Compliance Report (`GET /api/compliance/report`) and hook trust verification.

## [1.7.0] - 2026-12-25

### Added
- **Phase 2 — Stage 6 (`P2.6`): Enterprise Security & Sovereignty Compliance Report:**
  - Added `GET /api/compliance/report` in `lc-server` (Admin/Reviewer RBAC enforced: `401` unauthenticated, `403` Engineer) returning a SHA-256 sealed JSON proof of `zero_egress`, `external_calls`, `audit_chain_valid`, and `audit_head_hash`.
  - Added one-click **Compliance Report** export button in `frontend/src/pages/AuditPage.tsx`.
  - Added `scripts/verify_hook_trust.sh` and `.agents/hook-trust.sha256` checksum manifest for script integrity verification.
  - Added Rust security regression test `test_compliance_report_rbac_and_seal`.

## [1.6.0] - 2026-12-25

### Added
- **Phase 2 — Stage 5 (`P2.5`): Full Deliverables Suite (`.docx`, `.xlsx`, `.pptx`):**
  - Added pure-stdlib OOXML PowerPoint board deck builder (`backend/deliverables/pptx_builder.py`) with SHA-256 sealing and XML escaping.
  - Wired `create_board_deck` action into `backend/deliverables/service.py`.
  - Upgraded `frontend/src/pages/SandboxPage.tsx` with **Word (`.docx`)**, **Excel (`.xlsx`)**, and **Deck (`.pptx`)** tabs, live formula inputs, QA verification badge, and direct one-click **Download** button.

## [1.5.0] - 2026-12-25

### Added
- **Phase 2 — Stage 4 (`P2.4`): Multimodal OCR & P&ID Inspection Studio:**
  - Added live `extract_document` action in `backend/ocr/service.py` invoking local Ollama `glm-ocr:q8_0` (`Text Recognition:`, `Table Recognition:`, `Formula Recognition:`), automatic offline HEIC/HEIF → PNG conversion via `/usr/bin/sips`, and regex equipment-tag extraction.
  - Added `frontend/src/pages/OcrPage.tsx` with drag-and-drop/picker for PNG/JPG/WebP/HEIC, Markdown preview, equipment tag badges, one-click **Index into RAG**, and **Send to Workbench**.
  - Wired **OCR Studio** (`3`) into sidebar (`AppLayout.tsx`), `⌘K` (`CommandPalette.tsx`), `App.tsx`, and `Icons.tsx` (`ScanIcon`).

## [1.4.0] - 2026-12-25

### Added
- **Phase 2 — Stage 3 (`P2.3`): Durable Storage & Persistent Vector RAG:**
  - Added pure-stdlib SQLite RAG store (`backend/rag/store.py`) persisting `documents` and `document_chunks` with optional local Ollama `nomic-embed-text` 768-dim embeddings (graceful BM25 fallback when Ollama is offline).
  - Added `index_doc`, `list_docs`, and `delete_doc` actions to `backend/rag/service.py`, and upgraded `hybrid_search` to load stored chunks and auto-embed queries via `nomic-embed-text`.
  - Added production PostgreSQL 16 + `pgvector` schema (`db/schema/pgvector_v1.sql`) with `vector(768)` HNSW cosine index.
  - Upgraded `frontend/src/pages/KnowledgePage.tsx` from `localStorage` to persistent server-backed SQLite RAG with `Embedded · 768-dim` / `BM25` badges and Refresh.
  - Added `data/` to `.gitignore`.

## [1.3.0] - 2026-12-25

### Added
- **Phase 2 — Stage 2 (`P2.2`): Autonomous Multi-Step Agent Tool Loop:**
  - New `rust_daemon/crates/lc-server/src/agent.rs` implementing `POST /api/agent/run` over SSE using `lc-agent::AgentLoopGuard` (`max_turns: 6`, repeated-error circuit breaker) and `lc-policy::evaluate`.
  - Executes real Python specialist workers (`sandbox.run`, `sandbox.check`, `deliverable.docx`, `ocr.validate`) iteratively and feeds structured tool results back to local Ollama `qwen3.5:9b`.
  - Added artifact checkpoint tracking (`AppState.undo_paths`) and `POST /api/tasks/{id}/undo` to cleanly remove files created by a task.
  - Upgraded `WorkbenchPage.tsx` with **Agent Mode** toggle, collapsible inline **Tool Call Cards** (status badge, args, result, duration), and **Undo files** button.
  - Added plan doc `docs/plans/2026-12-25-phase-2-stage-2.md`.

## [1.2.0] - 2026-12-25

### Added
- **Phase 2 — Stage 1 (`P2.1`): Real Token Streaming, Multi-Turn Chat & Artifact Downloads:**
  - `POST /api/chat/stream` in `lc-server` streaming real NDJSON tokens from local Ollama `/api/chat` (`stream: true`) as SSE `data: {...}` frames (`model_selected`, `model_loading`, `token_delta`, `file_written`, `egress_snapshot`, `task_completed`).
  - In-memory multi-turn conversation history keyed by `conversation_id` (`AppState.conversations`).
  - Concurrent thread-per-connection handling in `serve_listener` + `POST /api/tasks/{id}/cancel` to stop active generation cleanly.
  - `GET /api/artifacts` (SHA-256 inventory) and `GET /api/artifacts/download?path=<rel>` with strict canonical path-traversal blocking (`403`) and `X-Content-SHA256` header.
  - React `WorkbenchPage.tsx` upgraded with multi-turn thread, live streaming Markdown rendering, **Stop** and **New chat** buttons, real backend phase status, and **Generated Artifacts** download panel.
  - Added Rust unit test `test_artifacts_traversal_and_cancel` and plan doc `docs/plans/2026-12-25-phase-2-stage-1.md`.

## [1.0.1] - 2026-12-25

### Added
- Added `OCR` (`glm-ocr:q8_0`) and optional `HEAVY` (`gemma4:26b`) model roles in `ModelRole` and `config/models.yaml`.
- Added Windows RTX 4060 8 GB parity profile (`config/profiles/cuda-8gb.yaml`) and built-in `cuda-8gb` config in `backend/core/config.py`.
- Added vision `images`, `think`, `num_ctx`, and `/api/embeddings` (`embed()`) support in `OllamaAdapter`, plus `LC_DRY_RUN` and `check_llm_health()` wiring in `backend/main.py`.

### Changed
- Updated `config/profiles/metal-24gb.yaml` and built-in `metal-24gb` profile to `qwen3.5:9b` (`planner`/`coder`/`vision`), `qwen3.5:4b` (`fast`, `think: false`), `glm-ocr:q8_0` (`ocr`), `nomic-embed-text` (`embedder`), and `gemma4:26b` (`heavy`).
- Updated `testing/backend/unit/test_model_router.py` for shared `qwen3.5:9b` residency, `cuda-8gb` swaps, and `OllamaAdapter` payload checks.

### Fixed
- Fixed `AttributeError` in `OllamaAdapter.generate()` dry-run mode where `request.effort.value` was referenced directly instead of `request.metadata.get("effort", "medium")`.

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
