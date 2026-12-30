# Sovereign Production OCR & RAG Pipeline Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:subagent-driven-development` (recommended) or `superpowers:executing-plans` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. Execute waves in parallel **only across disjoint Owned Paths**, following `.agents/swarm-routing.yaml`.

**Goal:** Close every defect and missing loop across all 10 LocalCodex OCR/RAG data pipelines to deliver a sovereign, auditable, zero-egress Production OCR system matching the Jam with AI 11-node baseline plus MRPL 26117 extensions.

**Architecture:** Extend the existing Rust daemon (`lc-server` / `lc-router` / `lc-policy` / `lc-audit` / `lc-sovereignty`) with unlocked bounded background jobs reusing `cancel_flags`, pure-stdlib Python JSON-RPC workers (`backend/ocr/`, `backend/rag/`), additive SQLite migrations (`ocr_blobs`, `ocr_documents`, `ocr_pages`, `ocr_jobs`) with parameterized `pgvector` parity, and React human-review/telemetry UI (`OcrPage`, `KnowledgePage`, `AuditPage`). Zero new external services or runtime dependencies.

**Tech Stack:** Rust (`lc-server`, `lc-router`, `lc-policy`, `lc-audit`, `lc-sovereignty`), Python 3 stdlib + `pypdfium2`/`pdftoppm`/Pillow/SQLite FTS5, optional PostgreSQL + `pgvector`, React + TypeScript + Vite, Ollama (`metal-24gb`/`cuda-8gb`) & `vLLM V1` (`cuda-24/48/80gb`).

**Spec:** [2026-12-30-production-ocr-pipeline-vision-and-design.md](./2026-12-30-production-ocr-pipeline-vision-and-design.md)

---

## Global Constraints

- **Zero Egress:** `external_calls == 0`; no cloud fallback, no CDNs, no Google Fonts, no external telemetry; `HF_HUB_OFFLINE=1`, `TRANSFORMERS_OFFLINE=1`, `DO_NOT_TRACK=1`.
- **Schema Preservation:** `contracts/workers/worker_rpc.schema.json` and `contracts/events/stream_event.schema.json` enforce `additionalProperties: false` on envelopes — add new optional fields only inside `args` / `result` (keep existing actions working).
- **Single-Line JSON Stdout:** `backend/worker_runner.py` must emit exactly one valid JSON line on stdout (all warnings/logs go to stderr).
- **Backwards-Compatible Tests (must remain green):** `test_rag_ingest.py:211` (`MAX_FILE_BYTES == 50 * 1024 * 1024`), `test_ocr_rag.py`, `test_rag_analytics.py` (insurance classifiers), `test_rag_scale_rbac.py` (fail-closed RBAC + 5k FTS5 `<250ms`), `test_worker_rpc.py`, `test_contract_schemas.py`, `test_frontend_offline.py` (zero external URLs, zero `innerHTML`).
- **Additive DB Migrations Only:** Never drop or rename existing `documents`, `document_chunks`, `document_chunks_fts`, or `ingest_jobs` columns.
- **No Hook Bypasses:** Never run `git commit --no-verify`, never edit `main` directly, never force-push.
- **Branch & Version Plan:** Work on a new feature branch (e.g., `feature/production-ocr-pipeline` off `feature/enterprise-rag-chat` once approved), SemVer minor bump **`4.1.0 → 4.2.0`**, update `VERSION`, `CHANGELOG.md`, `docs/VERSION_LEDGER.md`, tag `v4.2.0`. Rollback: `git checkout <pre-feature-sha>` or `git revert` per Conventional Commit (zero history rewriting).

## Review Focus

Seven subtle failure modes not covered by existing tests — each pinned to the task owning the code:

1. **8.9–10 MB upload silently failing HTTP 400:** File passes `KnowledgePage.tsx:592` (`10 MB` raw) and `OcrPage.tsx` (no limit), expands >12 MiB in base64, rejected by `routes.rs:268-270`. *(Pinned by S6 & S7)*
2. **VLM downgrade overwriting good cheap OCR:** `glm-ocr:q8_0` scores `0.79` (valid tags), escalates to `qwen3.5:9b` which hallucinates/returns `0.30`; current code overwrites unconditionally and still emits `qa_verified: true`. *(Pinned by S3 & S4)*
3. **Silent tail truncation on >10-page PDFs or >200k-char docs:** Pages 11–N and chars >200k disappear with no `truncated: true` flag in DB or UI. *(Pinned by S4, S5 & S7)*
4. **Global Rust daemon deadlock:** A slow OCR or `ingest-folder` call holds `state.lock()` across `wait_with_output()` with no timeout, hanging `/api/health` and `/api/tasks/:id/cancel`. *(Pinned by S6)*
5. **5-letter MRPL tags dropped in RAG + blank AuditPage timestamps:** OCR regex `{2,5}` captures `HCVAA-101`, RAG regex `{2,4}` drops it; `AuditPage.tsx:76` reads `evt.timestamp` instead of `timestamp_ms`. *(Pinned by S2 & S7)*
6. **Mixed 768/1024 embedding crash + permanent `embedded=0` skip + NaN poison:** Switching `nomic-embed-text` (768) ↔ `bge-m3` (1024) crashes `hybrid_search` with `ValueError`, NaN corrupts sort order, and `skip_if_unchanged=True` permanently skips docs ingested while Ollama was down. *(Pinned by S5, S6 & S8)*
7. **Broken tables, RBAC starvation, stale chunks & false-positive RRF:** Splitting tables mid-row drops headers, post-filtering `allowed_roles` after `LIMIT top_k * 2` starves authorized users, re-OCR/human edits leave stale chunks, lowercase/`PSV-10` vs `PSV-101` tag boost fails, and irrelevant queries return rank #1 (`1/61`) with no `low_confidence` abstention flag. *(Pinned by S5 & S8)*

---

## Effort-Routed Multi-Agent Execution Matrix & Wave DAG

```mermaid
flowchart LR
    subgraph W1["Wave 1 — Parallel (Shared Config, Constants, Runner)"]
        S1["S1-config (low)"]
        S2["S2-constants (low)"]
        S3["S3-runner-fix (low)"]
    end
    subgraph W2["Wave 2 — Parallel (Core Engines & Daemon)"]
        S4["S4-ocr-engine (high)"]
        S5["S5-rag-lineage (high)"]
        S6["S6-rust-daemon (high)"]
    end
    subgraph W3["Wave 3 — Parallel (UI, Contracts & Eval)"]
        S7["S7-frontend-ocr (medium)"]
        S8["S8-tests-eval (medium)"]
    end
    W4["Wave 4 — Parent Integrator (high): Full Suite + Sovereignty + v4.2.0"]
    S1 & S2 & S3 --> S4 & S5 & S6
    S4 & S5 & S6 --> S7 & S8
    S7 & S8 --> W4
```

| Task | Agent Effort | Antigravity Model | Codex CLI | Claude Code | Auto-Escalation Trigger |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `S1-config` | **`low`** | `gemini-helium-low` (`flash`) | `reasoning_effort: low` | `haiku` (`low`) | 2 failures / ambiguity / >3 extra files → `medium` |
| `S2-constants` | **`low`** | `gemini-helium-low` (`flash`) | `reasoning_effort: low` | `haiku` (`low`) | 2 failures / regex regression → `medium` |
| `S3-runner-fix` | **`low`** | `gemini-helium-low` (`flash`) | `reasoning_effort: low` | `haiku` (`low`) | 2 failures / RPC schema break → `medium` |
| `S4-ocr-engine` | **`high`** | `gemini-helium-high` | `reasoning_effort: high` | `sonnet` (`high`) | Complex SQLite + tiling + retry + escalation |
| `S5-rag-lineage` | **`high`** | `gemini-helium-high` | `reasoning_effort: high` | `sonnet` (`high`) | Table-aware chunking, embedding isolation, WAL, abstention |
| `S6-rust-daemon` | **`high`** | `gemini-helium-high` | `reasoning_effort: high` | `sonnet` (`high`) | Concurrency + RBAC + policy + HTTP body cap |
| `S7-frontend-ocr` | **`medium`** | `gemini-helium-medium` | `reasoning_effort: medium` | `sonnet` (`medium`) | 2 failures / TS build issue → `high` |
| `S8-tests-eval` | **`medium`** | `gemini-helium-medium` | `reasoning_effort: medium` | `sonnet` (`medium`) | 2 failures / flaky live contract → `high` |
| `W4-integrate` | **`high`** | Parent orchestrator | Parent orchestrator | Parent orchestrator | Final verification, version bump, tag |

> **Disjoint Ownership Guarantee:** No two sibling agents in the same wave ever edit the same file. Wave `N` must pass its targeted tests and commit before Wave `N+1` starts.

---

## Wave 1 — Shared Config, Constants & Runner Fail-Closed Fix (Parallel)

### Task S1 (`S1-config`, effort: `low`): Normalize Model Profiles, Policy Tools & PgVector Dim

**Owned Files (Modify):**
- `config/models.yaml`
- `config/profiles/cuda-8gb.yaml`
- `config/profiles/cuda-24gb.yaml`
- `config/profiles/cuda-48gb.yaml`
- `config/profiles/cuda-80gb.yaml`
- `config/profiles/metal-24gb.yaml`
- `config/policy.yaml`
- `db/schema/pgvector_v1.sql`
- `db/README.md` (document embedding-dim migration note)

**Forbidden Paths:** Everything under `backend/`, `rust_daemon/`, `frontend/`, `testing/`.

**Interfaces:**
- Produces: Explicit `ocr` and `is_heavy` entries on all 5 profiles; `classification_tiers: [public, internal, confidential, restricted]` and mutating KB tools (`kb.write`, `kb.delete`, `kb.clear`, `ocr.correct_page`) in `config/policy.yaml`; parameterized embedding-dimension comment/template (`768` Ollama / `1024` `bge-m3`) in `db/schema/pgvector_v1.sql`.

- [ ] **Step 1: Verify current profile & policy keys pass baseline tests**
  Run: `pytest testing/backend/unit/test_model_router.py testing/backend/unit/test_core_and_sovereignty.py`
  Expected: PASS (establishes clean baseline).
- [ ] **Step 2: Update `config/profiles/cuda-{24,48,80}gb.yaml` & `config/profiles/cuda-8gb.yaml`**
  Add explicit `ocr` role entry (routing to `vllm-vl` / `Qwen/Qwen2.5-VL-7B-Instruct-AWQ` where no separate OCR server exists) and consistent boolean `is_heavy` on every role. Preserve `metal-24gb.yaml` model IDs and VRAM estimates (`ocr: glm-ocr:q8_0`, `vision: qwen3.5:9b`, `embedder: nomic-embed-text`).
- [ ] **Step 3: Update `config/policy.yaml`**
  Add `classification_tiers: [public, internal, confidential, restricted]` and explicit tool lists distinguishing read-safe (`kb.search`, `ocr.inspect`) from mutating (`kb.write`, `kb.delete`, `kb.clear`, `ocr.correct_page`), keeping `reviewer` read-only unless user overrides Decision #3.
- [ ] **Step 4: Document/parameterize `db/schema/pgvector_v1.sql`**
  Replace hardcoded `vector(768)` assumption comment with clear `768` (`nomic-embed-text`) vs `1024` (`BAAI/bge-m3`) profile guidance + optional `db/migrations/` SQL note for 1024-dim CUDA deployments (without breaking SQL syntax validation).
- [ ] **Step 5: Verify & Commit**
  Run: `pytest testing/backend/unit/test_model_router.py testing/backend/unit/test_core_and_sovereignty.py`
  Expected: PASS.
  Commit: `chore(config): align ocr role, policy tiers, and pgvector dim notes`

---

### Task S2 (`S2-constants`, effort: `low`): Create Single Source of Truth for OCR/RAG Constants

**Owned Files:**
- Create: `backend/shared/ocr_constants.py`
- Modify: `backend/ocr/service.py` (only line 54 `_TAG_RE` import — no other edits!)
- Modify: `backend/rag/service.py` (only line 18 `EQUIPMENT_TAG_PATTERN` import — no other edits!)
- Test: `testing/backend/unit/test_ocr_constants.py` (new)

**Forbidden Paths:** `rust_daemon/`, `frontend/`, `config/`, `backend/worker_runner.py`, `backend/rag/store.py`, `backend/rag/ingest_queue.py`.

**Interfaces:**
- Produces in `backend/shared/ocr_constants.py`:
  - `EQUIPMENT_TAG_REGEX: str = r"\b[A-Z]{2,5}-\d{2,4}[A-Z]?\b"`
  - `EQUIPMENT_TAG_PATTERN: re.Pattern[str]`
  - `MAX_UPLOAD_BYTES: int = 50 * 1024 * 1024`
  - `MAX_INDEXED_TEXT_CHARS: int = 200_000`
  - `DEFAULT_OCR_DPI: int = 250`
  - `DEFAULT_QUALITY_THRESHOLD: float = 0.80`
  - `DEFAULT_MAX_TILES: int = 24`
  - `CLASSIFICATION_TIERS: tuple[str, ...] = ("public", "internal", "confidential", "restricted")`

- [ ] **Step 1: Write failing test `testing/backend/unit/test_ocr_constants.py`**
  Assert `EQUIPMENT_TAG_PATTERN` matches `"PSV-101"`, `"HCVAA-101"`, and `"TICVS-204B"`; assert `backend.ocr.service._TAG_RE.pattern == backend.rag.service.EQUIPMENT_TAG_PATTERN.pattern`; assert `MAX_UPLOAD_BYTES == 50 * 1024 * 1024` and `DEFAULT_OCR_DPI == 250`.
- [ ] **Step 2: Run test to verify failure**
  Run: `pytest testing/backend/unit/test_ocr_constants.py`
  Expected: FAIL (`ModuleNotFoundError` / regex mismatch `{2,5}` vs `{2,4}`).
- [ ] **Step 3: Create `backend/shared/ocr_constants.py` and re-export in `ocr/service.py:54` and `rag/service.py:18`**
- [ ] **Step 4: Run tests to verify pass**
  Run: `pytest testing/backend/unit/test_ocr_constants.py testing/backend/unit/test_ocr_rag.py`
  Expected: PASS.
- [ ] **Step 5: Commit**
  Commit: `refactor(shared): unify ocr and rag equipment tag regex and limits`

---

### Task S3 (`S3-runner-fix`, effort: `low`): Fail-Closed `qa_verified` Default in `worker_runner.py`

**Owned Files:**
- Modify: `backend/worker_runner.py` (line 105-107 + stderr logging safety)
- Test: `testing/backend/integration/test_worker_rpc.py`

**Forbidden Paths:** `backend/ocr/`, `backend/rag/`, `rust_daemon/`, `frontend/`, `config/`.

**Interfaces:**
- Consumes: worker dispatcher return `dict`.
- Produces: When `worker == "ocr"` and `result` omits boolean `qa_verified`, `WorkerResponse["qa_verified"]` **must default to `False`** (fail-closed). Other workers keep existing explicit boolean contract (`bool(raw_qa)` if `isinstance(raw_qa, bool)` else `False` for `ocr`, `True` only for non-OCR legacy actions until migrated — explicitly documented).

- [ ] **Step 1: Add failing test in `testing/backend/integration/test_worker_rpc.py`**
  `test_ocr_missing_qa_verified_fails_closed`: assert an OCR result dict without `"qa_verified"` yields response `qa_verified is False`; `test_ocr_explicit_qa_verified_true_passes` yields `True`.
- [ ] **Step 2: Run test to verify failure**
  Run: `pytest testing/backend/integration/test_worker_rpc.py -k qa_verified`
  Expected: FAIL (currently line 106 defaults `True`).
- [ ] **Step 3: Update `backend/worker_runner.py:105-107`**
  Change default: `default_qa = False if worker == "ocr" else True`, `qa_verified = raw_qa if isinstance(raw_qa, bool) else default_qa`.
- [ ] **Step 4: Run tests & schema validation**
  Run: `pytest testing/backend/integration/test_worker_rpc.py; python -m unittest discover -s testing/contracts -v`
  Expected: PASS.
- [ ] **Step 5: Commit**
  Commit: `fix(worker-runner): fail closed on missing ocr qa_verified flag`

---

## Wave 2 — Core OCR Engine, RAG Lineage & Rust Daemon Hardening (Parallel)

*(Starts after Wave 1 commits cleanly.)*

### Task S4 (`S4-ocr-engine`, effort: `high`): Harden 3-Tier OCR, Blob Store, Quarantine & Re-Validation

**Owned Files:**
- Modify: `backend/ocr/schemas.py`
- Modify: `backend/ocr/repository.py` (implement `SqliteOcrRepository`)
- Modify: `backend/ocr/tiler.py` (keep pure stdlib; ensure tile coord metadata helper)
- Modify: `backend/ocr/service.py`
- Test: `testing/backend/unit/test_ocr_rag.py`
- Test: `testing/backend/unit/test_ocr_repository.py` (new)

**Forbidden Paths:** `backend/rag/`, `backend/worker_runner.py`, `rust_daemon/`, `frontend/`, `config/`.

**Interfaces:**
- Consumes: `backend.shared.ocr_constants` (`MAX_UPLOAD_BYTES`, `DEFAULT_OCR_DPI`, `DEFAULT_QUALITY_THRESHOLD`, `DEFAULT_MAX_TILES`, `EQUIPMENT_TAG_PATTERN`).
- Produces:
  - SQLite tables (additive, `CREATE TABLE IF NOT EXISTS` in `SqliteOcrRepository`):
    - `ocr_blobs(sha256 PK, mime_type, size_bytes, storage_relpath, original_filename, created_at, last_accessed_at)`
    - `ocr_documents(ocr_doc_id PK, blob_sha256 FK, filename, page_count, status CHECK(...), department, classification, allowed_roles_json, created_by, created_at, updated_at, truncated, error_json)`
    - `ocr_pages(ocr_doc_id FK, page_no, route_tier CHECK('digital','ocr','vlm','human'), engine, model_id, quality, qa_passed, escalated, retries, latency_ms, tokens_out, text_markdown, tags_json, tile_refs_json, review_status CHECK('auto_pass','quarantined','approved','rejected'), reviewed_by, reviewed_at, PK(ocr_doc_id, page_no))`
    - `ocr_jobs(job_id PK, ocr_doc_id FK, status, total_pages, processed_pages, quarantined_pages, failed_pages, error_text, created_at, updated_at)`
  - `validate_upload_header(data, filename, max_bytes=MAX_UPLOAD_BYTES)` supporting PDF, PNG, JPEG, TIFF, **HEIC/HEIF**, **WebP**.
  - `_extract_image_with_escalation(...)`: transient retry/backoff (`max_retries=2`), **keep-best** comparison (`vlm` replaces `ocr` only if `vlm.quality > ocr.quality` or resolves failed validation gate), returns `qa_verified`, `retries`, `latency_ms`, `review_status`.
  - `_render_and_extract_pdf(...)`: checks native selectable text FIRST (uses `pymupdf`/`pypdf`/`pdftotext` before calling OCR/VLM when digital text passes quality gate!), `max_pages=0` processes **all** pages (sets `truncated=True` + `total_pages` if caller passes explicit cap `< total_pages`), defaults `dpi=DEFAULT_OCR_DPI` (250).
  - New `dispatch_ocr_action` actions: `"build_pid_tiles"`, `"get_ocr_doc"`, `"list_review_queue"`, `"submit_page_correction"` (re-runs quality/tag validation and updates `review_status` → `'approved'` or `'quarantined'`, enforcing role check on `user_role`).
  - Content-addressed blob writer under `data/ocr_blobs/<sha256[:2]>/<sha256>.<ext>` (configurable `blob_root` for isolated unit tests).

- [ ] **Step 1: Write failing tests in `test_ocr_rag.py` and `test_ocr_repository.py`**
  Cover: (a) HEIC & WebP magic bytes accepted, spoofed `.pdf` rejected; (b) `extract_document` & `inspect_pdf` auto-reject bad magic bytes; (c) **VLM downgrade test** (`glm-ocr` quality `0.78` vs `qwen3.5:9b` quality `0.30` → keeps `glm-ocr` text, records `escalated=True` and `qa_verified=False` / `review_status="quarantined"`); (d) transient `URLError` retries up to `max_retries=2` and records `retries`; (e) native-text PDF skips Ollama OCR call; (f) `max_pages=0` renders all pages and explicit `max_pages=2` on 4-page PDF sets `truncated=True, total_pages=4`; (g) `SqliteOcrRepository` blob dedupe by SHA-256, page persistence, quarantine listing, and `submit_page_correction` re-validation (rejects `user_role="reviewer"`).
- [ ] **Step 2: Run tests to verify failure**
  Run: `pytest testing/backend/unit/test_ocr_rag.py testing/backend/unit/test_ocr_repository.py`
  Expected: FAIL.
- [ ] **Step 3: Implement `schemas.py`, `repository.py` (`SqliteOcrRepository`), `tiler.py` helpers, and `service.py` upgrades**
  Use profile-supplied `profile_ocr_model` / `profile_vlm_model` args when present (fallback to defaults only for standalone tests); keep pure stdlib (zero new pip packages); emit structured logs to `sys.stderr` only.
- [ ] **Step 4: Run tests & lint**
  Run: `pytest testing/backend/unit/test_ocr_rag.py testing/backend/unit/test_ocr_repository.py; ruff check backend/ocr`
  Expected: PASS.
- [ ] **Step 5: Commit**
  Commit: `feat(ocr): add blob store, native-first routing, keep-best escalation, retries, and review queue`

---

### Task S5 (`S5-rag-lineage`, effort: `high`): Senior RAG Hardening — Provenance, Table-Aware Chunking, Embedding Isolation, WAL & Abstention

**Owned Files:**
- Modify: `backend/rag/service.py` *(moved here exclusively in Wave 2 after S2 regex-only Wave 1 commit)*
- Modify: `backend/rag/store.py`
- Modify: `backend/rag/ingest_queue.py`
- Modify: `backend/rag/extractors.py`
- Test: `testing/backend/unit/test_rag_ingest.py`
- Test: `testing/backend/unit/test_rag_senior_hardening.py` (new)

**Forbidden Paths:** `backend/ocr/`, `backend/worker_runner.py`, `backend/rag/analytics.py` (keep insurance classifiers intact!), `rust_daemon/`, `frontend/`.

**Interfaces:**
- Consumes: `backend.shared.ocr_constants` (`MAX_UPLOAD_BYTES`, `MAX_INDEXED_TEXT_CHARS`, `EQUIPMENT_TAG_PATTERN`), OCR page dicts `{ocr_doc_id, blob_sha256, page_no, route_tier, engine, quality, review_status, tile_refs, text}`, optional `profile_embed_model` / `profile_embed_base_url` / `profile_embed_api` (`"ollama"|"openai"`).
- Produces:
  - Additive columns in `documents` (`_DOCUMENT_MIGRATIONS`): `ocr_doc_id TEXT`, `blob_sha256 TEXT` (hash of original binary, distinct from text hash).
  - Additive nullable columns in `document_chunks` (`_CHUNK_MIGRATIONS`): `embedding_model TEXT`, `ocr_engine TEXT`, `ocr_quality REAL`, `route_tier TEXT`, `review_status TEXT`, `section_path TEXT`, `tile_id TEXT`, `bbox_json TEXT`.
  - Enable `PRAGMA journal_mode = WAL` once per DB init and cache `_ensure_fts5` check (remove double `COUNT(*)` per `_connect()`). Use SQL `COUNT(*)`/`SUM(...)` for `count_documents`/`kb_stats`.
  - Hard guard in `upsert_document` / OCR indexing path: **refuse `review_status` in `("quarantined", "rejected")`**; purge stale chunks atomically on re-OCR/human correction for same `ocr_doc_id` or `document_id`.
  - **Table-aware contextual chunker (`service.py`):** never hard-cut Markdown tables mid-row; repeat table header + separator rows on splits; handle consecutive headings cleanly; prepend concise contextual header (`[filename | section_path | p.{page_no}]`); add configurable chunk overlap; preserve per-page breaks (`\f`) inside `index_file` (stop forcing `page_no=1`!).
  - **Tile-to-chunk attribution:** when OCR supplies per-tile segments, chunk per tile preserving `tile_id` and `bbox_json`.
  - **Embedding isolation & backfill:** store `embedding_model` + `embedding_dim` per chunk; enforce `math.isfinite` & zero-norm guards in `pack_vector` / `cosine_similarity`; filter candidates by active `(embedding_model, embedding_dim)` before cosine similarity; `skip_if_unchanged=True` must NOT skip `embedded == 0` or mismatched `embedding_model`; add `backfill_embeddings` RAG action; support profile-injected OpenAI-compatible `/v1/embeddings` alongside Ollama `/api/embed` + retry/backoff (`max_retries=2`).
  - **Hybrid retrieval calibration:** case-insensitive word-boundary tag boosting (`\b` boundary so `PSV-10` does NOT boost `PSV-101`); preserve single-digit refinery unit IDs (`"Train 1"`, `"Unit 2"`); apply RBAC `allowed_roles` filtering **before** `LIMIT top_k`; return `low_confidence: bool` + `abstention_reason` when top cosine/BM25 score falls below calibrated threshold; surface full provenance in `_build_hit` (`ocr_engine`, `ocr_quality`, `route_tier`, `section_path`, `tile_id`, `bbox_json`, `blob_sha256`).
  - Replace silent `except` swallows in `extractors.py` and `store.py:fts_search` with structured `sys.stderr` warnings.

- [ ] **Step 1: Write failing tests in `test_rag_ingest.py` & `test_rag_senior_hardening.py`**
  Cover: (a) provenance survives `upsert_document` → `hybrid_search` (`_build_hit`); (b) >200k-char doc emits `truncated=True`; (c) transient embed timeout retries twice and succeeds; (d) `MAX_FILE_BYTES == 50 * 1024 * 1024` passes; (e) `ingest_folder` passes `max_pages=0`; (f) **table row-25 header retention** + consecutive heading preservation + chunk overlap; (g) **768↔1024 mixed-dim query does NOT raise `ValueError`** + NaN vector ignored + `embedded=0` re-ingested on `skip_if_unchanged=True`; (h) **RBAC pre-filter** (restricted docs in top scores do not starve authorized hits); (i) **lowercase `"hcvaa-101"` boosted & `PSV-10` does NOT boost `PSV-101`** + `"Train 1"` preserved; (j) **quarantined/rejected page refused from indexing & stale chunks purged on re-OCR/correction**; (k) **irrelevant query emits `low_confidence=True`**; (l) **multi-page `index_file` preserves `page_no > 1`**.
- [ ] **Step 2: Run tests to verify failure**
  Run: `pytest testing/backend/unit/test_rag_ingest.py testing/backend/unit/test_rag_senior_hardening.py`
  Expected: FAIL on new tests.
- [ ] **Step 3: Implement changes across `service.py`, `store.py`, `ingest_queue.py`, and `extractors.py`**
- [ ] **Step 4: Run full RAG unit suite & lint**
  Run: `pytest testing/backend/unit/test_rag_ingest.py testing/backend/unit/test_rag_senior_hardening.py testing/backend/unit/test_rag_scale_rbac.py testing/backend/unit/test_rag_analytics.py testing/backend/unit/test_rag_intelligence.py; ruff check backend/rag`
  Expected: PASS (`5k FTS5 < 250ms` & insurance classifiers preserved).
- [ ] **Step 5: Commit**
  Commit: `feat(rag): add table-aware chunking, embedding isolation, wal, abstention, and ocr provenance`

---

### Task S6 (`S6-rust-daemon`, effort: `high`): Unlock Daemon, Bound Jobs, Fix RBAC/Policy/Audit & Add `/api/ocr/*`

**Owned Files:**
- Modify: `rust_daemon/crates/lc-router/src/profile.rs` (and router tests if needed)
- Modify: `rust_daemon/crates/lc-policy/src/lib.rs`
- Modify: `rust_daemon/crates/lc-server/src/lib.rs`
- Modify: `rust_daemon/crates/lc-server/src/routes.rs`
- Test: Rust unit/integration tests inside `lc-router`, `lc-policy`, `lc-server`

**Forbidden Paths:** `backend/`, `frontend/`, `config/`, `testing/eval/`.

**Interfaces:**
- Consumes: `config/profiles/*.yaml` (`ocr`, `heavy`, `is_heavy`), `config/policy.yaml` (`kb.write`, `kb.delete`, `kb.clear`, `ocr.correct_page`), Python worker actions from `S4`.
- Produces:
  - `ModelRole::Ocr` and `ModelRole::Heavy` in `lc-router`.
  - Raise HTTP `Content-Length` cap in `routes.rs:268-270` to **`70 * 1024 * 1024`** (supports 50 MB raw base64 JSON cleanly, matching `MAX_UPLOAD_BYTES`) — reject larger payloads with clear `413 Payload Too Large` JSON error (never opaque 400).
  - **Unlock `state.lock()`** around `spawn_python_worker_command` (follow `handle_kb_pick_folder_unlocked` pattern at `routes.rs:2607-2650`): `/api/health`, `/api/network/status`, `/api/audit/events`, and `/api/tasks/:id/cancel` remain responsive during slow OCR/ingest!
  - Add timeout (`max_runtime_s`, kill child on timeout) + stdout size guard in `spawn_python_worker_command`.
  - Bounded background OCR job runner (`Arc<Mutex<HashMap<String, OcrJobRecord>>>` + reuse `cancel_flags` + single active heavy slot when `swap_policy == single_active_heavy`).
  - New HTTP routes:
    - `POST /api/ocr/jobs` → `202 Accepted` `{job_id, ocr_doc_id, status: "queued"}`
    - `GET /api/ocr/jobs/:id` → `OcrJobRecord`
    - `GET /api/ocr/docs/:id` → full `ocr_documents` + `ocr_pages`
    - `GET /api/ocr/review-queue` → quarantined pages
    - `POST /api/ocr/docs/:id/pages/:page_no/correct` → RBAC-gated (`admin`/`engineer` only), forwards to `ocr.submit_page_correction`, logs `ocr_corrected` audit event
    - `POST /api/ocr/docs/:id/index` → indexes approved/auto-pass pages into RAG preserving provenance
  - `handle_run_worker`: inject server JWT `user_role` into **all** workers (`ocr`, `rag`, `deliverables`, `sandbox`); fix `policy_tool_for_worker` so mutating RAG actions map to `kb.write`/`kb.delete`/`kb.clear` (and `handle_kb_ingest_folder` runs `lc_policy::evaluate`); handle `Decision::Ask` with `409 approval_required` (never silent allow); inject resolved profile `profile_ocr_model` / `profile_vlm_model` into `ocr` args **AND `profile_embed_model` / `profile_embed_base_url` / `profile_embed_api` into `rag` args**; call `guard.egress.record_local_allowed()` on local worker calls; log OCR telemetry (`engine`, `quality`, `escalated`, `retries`, `latency_ms`) into `lc-audit`.
  - `AppState::append_audit`: return `Result<(), LcError>` or set visible `audit_write_error` flag instead of swallowing silently with `eprintln!`.

- [ ] **Step 1: Write failing Rust tests**
  Cover: (a) `ModelRole::Ocr` & `ModelRole::Heavy` parse from YAML; (b) `policy_tool_for_worker` maps `index_doc` → `kb.write`, `delete_doc` → `kb.delete`, `clear_kb` → `kb.clear`, `hybrid_search` → `kb.search`; (c) `Decision::Ask` returns `409` on `POST /api/workers/run` without approval; (d) `Content-Length > 70 MiB` returns `413`; (e) concurrent `GET /api/health` responds `<50ms` while a mock slow worker runs; (f) `ocr` worker receives injected `user_role` & resolved profile models.
- [ ] **Step 2: Run `cargo test --manifest-path rust_daemon/Cargo.toml`**
  Expected: FAIL on new tests.
- [ ] **Step 3: Implement changes in `lc-router`, `lc-policy`, and `lc-server` (`lib.rs`, `routes.rs`)**
- [ ] **Step 4: Run `cargo test` and build `lc-server`**
  Run: `cargo test --manifest-path rust_daemon/Cargo.toml; cargo build --manifest-path rust_daemon/Cargo.toml --bin lc-server`
  Expected: PASS and binary built cleanly.
- [ ] **Step 5: Commit**
  Commit: `feat(daemon): unlock worker execution, add async ocr jobs, enforce rbac/policy, raise body cap`

---

## Wave 3 — Frontend UI & Offline Evaluation Harness (Parallel)

*(Starts after Wave 2 commits cleanly.)*

### Task S7 (`S7-frontend-ocr`, effort: `medium`): Review Queue UI, Aligned Size Limits, Truncation Banners & Audit Timestamp Fix

**Owned Files:**
- Modify: `frontend/src/services/api.ts`
- Modify: `frontend/src/pages/OcrPage.tsx`
- Modify: `frontend/src/pages/KnowledgePage.tsx`
- Modify: `frontend/src/pages/AuditPage.tsx`

**Forbidden Paths:** `backend/`, `rust_daemon/`, `config/`, `testing/eval/`.

**Interfaces:**
- Consumes: Rust HTTP routes & JSON shapes from `S6` (`POST /api/ocr/jobs`, `GET /api/ocr/jobs/:id`, `GET /api/ocr/docs/:id`, `GET /api/ocr/review-queue`, `POST /api/ocr/docs/:id/pages/:page_no/correct`, `POST /api/ocr/docs/:id/index`, `AuditRecord.timestamp_ms`).
- Produces:
  - `api.ts`: typed `OcrPageRecord`, `OcrJobRecord`, `AuditEvent` (`timestamp_ms?: number`), `MAX_CLIENT_UPLOAD_BYTES = 50 * 1024 * 1024` matching daemon + backend, default `AbortController` timeout on `request()` (configurable per call).
  - `OcrPage.tsx`: client-side **50 MB** check before `FileReader`, remove hardcoded `max_pages: 10` (send `0` = all) and remove hardcoded `model_id: "glm-ocr:q8_0"`, async job polling with progress & cancel button, **truncation warning banner** if `truncated === true`, **Human Review Queue tab** showing quarantined pages with editable text + re-validate & approve button + "Index With Provenance" calling `POST /api/ocr/docs/:id/index` (instead of flattening to `ocr-{fileName}.md`).
  - `KnowledgePage.tsx`: align upload limit check to `MAX_CLIENT_UPLOAD_BYTES` (50 MB), show explicit warning banner if text > 200k chars is truncated (never silent slice), surface `refreshStats`/`refreshJobs` error state cleanly.
  - `AuditPage.tsx`: format `evt.timestamp_ms` (ISO/local string, fallback to `evt.timestamp`) so inspector timestamps are never blank; preserve zero `innerHTML` and zero external URLs.

- [ ] **Step 1: Verify offline frontend test baseline**
  Run: `python -m unittest discover -s testing/frontend/unit -v`
  Expected: PASS.
- [ ] **Step 2: Update `frontend/src/services/api.ts` with typed OCR job/review/audit interfaces and client upload limit constant**
- [ ] **Step 3: Update `OcrPage.tsx`, `KnowledgePage.tsx`, and `AuditPage.tsx`**
- [ ] **Step 4: Build & verify offline safety**
  Run: `npm --prefix frontend run build; python -m unittest discover -s testing/frontend/unit -v`
  Expected: Zero TS/Vite errors, `test_frontend_offline.py` PASS (zero external URLs, zero `innerHTML`).
- [ ] **Step 5: Commit**
  Commit: `feat(ui): add ocr review queue, async job polling, truncation banners, and fix audit timestamps`

---

### Task S8 (`S8-tests-eval`, effort: `medium`): API Contract Tests & Offline OCR/RAG Golden Eval Harness

**Owned Files:**
- Create: `testing/eval/golden_ocr_eval.py`
- Create: `testing/eval/README.md`
- Create: `testing/eval/fixtures/` (small synthetic local text/tag/table fixture JSONs — zero confidential MRPL data)
- Create: `testing/backend/unit/test_ocr_pipeline_e2e.py`
- Modify: `testing/backend/api/test_api_contracts.py`
- Modify: `docs/CUDA_VERIFICATION.md` (add eval command & OCR metric column templates)

**Forbidden Paths:** `backend/`, `rust_daemon/`, `frontend/`, `config/`.

**Interfaces:**
- Consumes: Live built `lc-server` binary (`S6`), Python OCR/RAG workers (`S4`, `S5`), shared constants (`S2`).
- Produces: Deterministic offline eval CLI (`python testing/eval/golden_ocr_eval.py --mode offline`) outputting JSON metrics `{cer, wer, tag_recall, tag_precision, table_fidelity, recall_at_5, escalation_rate, external_calls}` with exit code `0` iff thresholds pass.

- [ ] **Step 1: Create `testing/eval/` synthetic fixtures & `golden_ocr_eval.py` (pure stdlib metrics: CER, WER, tag recall/precision, `recall@5`, `abstention_accuracy`, `table_header_retention`)**
- [ ] **Step 2: Write `testing/backend/unit/test_ocr_pipeline_e2e.py`**
  Run full in-process pipeline: Upload → Magic-Byte Check → `SqliteOcrRepository` Blob Store → Route (native vs cheap OCR vs VLM keep-best) → Quarantine → Human Correction → Re-validate → Assemble (5-letter MRPL tags preserved, tile attribution, multi-page `page_no > 1`) → SQLite FTS5 Index with Provenance (refusing quarantined pages & purging stale chunks on re-OCR) → Hybrid Search citation + mixed-dim/backfill + unanswerable abstention + lowercase/boundary tag boost check.
- [ ] **Step 3: Extend `testing/backend/api/test_api_contracts.py`**
  Test `POST /api/ocr/jobs` (`202`), `GET /api/ocr/jobs/:id`, `GET /api/ocr/review-queue`, `POST /api/ocr/docs/:id/pages/:page_no/correct` (403 for `reviewer`), `413` on >70 MiB header, `409` on `Decision::Ask`, and responsive `/api/health`.
- [ ] **Step 4: Run all new tests & eval**
  Run: `pytest testing/backend/unit/test_ocr_pipeline_e2e.py testing/backend/api/test_api_contracts.py; python testing/eval/golden_ocr_eval.py --mode offline`
  Expected: PASS (`external_calls == 0`).
- [ ] **Step 5: Commit**
  Commit: `test(ocr): add e2e pipeline tests, api contract tests, and offline golden eval harness`

---

## Wave 4 — Parent Integration, Sovereignty Verification & Release (`v4.2.0`)

**Owner:** Parent Orchestrator Agent (`high` effort)

- [ ] **Step 1: Run full Python test suite**
  `pytest`
- [ ] **Step 2: Run contract & offline frontend checks**
  `python -m unittest discover -s testing/contracts -v; python -m unittest discover -s testing/frontend/unit -v`
- [ ] **Step 3: Run lint, format & typecheck**
  `ruff check backend testing; black --check backend testing; isort --check backend testing; mypy backend`
- [ ] **Step 4: Run Rust daemon tests & release build**
  `cargo test --manifest-path rust_daemon/Cargo.toml`
- [ ] **Step 5: Run frontend production build**
  `npm --prefix frontend run build`
- [ ] **Step 6: Verify Zero-Egress & Offline Eval**
  Confirm `external_calls == 0` via `GET /api/network/status` and `python testing/eval/golden_ocr_eval.py --mode offline`.
- [ ] **Step 7: Version Bump & Ledger**
  Update `VERSION` → `4.2.0`, add Keep a Changelog entry in `CHANGELOG.md`, append commit summary to `docs/VERSION_LEDGER.md`, run `git commit` (all hooks green, no `--no-verify`), and create annotated tag:
  `git tag -a v4.2.0 -m "release(v4.2.0): sovereign production ocr pipeline, review queue, and eval harness"`
- [ ] **Step 8: SessionEnd Summary**
  Verify clean `git status`, report exact changed files, test outputs, commit hash, tag `v4.2.0`, and any deferred Phase-2 items (deskew/orientation preprocessing if eval shows need, live `PgVectorStore` wiring for `>50k` chunks).
