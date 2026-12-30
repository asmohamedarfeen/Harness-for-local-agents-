# Sovereign Production OCR & RAG Pipeline — Vision, Architecture & Data Integrity Design

**Date:** 2026-12-30
**Project:** LocalCodex — Sovereign On-Premise Agentic AI Workbench (**MRPL Problem Statement 26117**)
**Status:** Draft Design (awaiting user approval before implementation; **no product code modified yet**)
**Baseline Reference:** *"How a Production OCR System Works — Store, route, validate, and catch failures"* (Jam with AI)
**Companion Plan:** [2026-12-30-production-ocr-pipeline-plan.md](./2026-12-30-production-ocr-pipeline-plan.md)

---

## 1. Intent, Vision & Why

### 1.1 Real-World Vision
LocalCodex exists to give MRPL refinery engineers, planners, and reviewers a **100% offline, air-gapped, auditable AI workbench** on open-weight local multimodal models (`metal-24gb` on MacBook M4 Pro, `cuda-8gb` on RTX 4060 laptops, and `cuda-24gb` / `cuda-48gb` / `cuda-80gb` Linux servers running `vLLM V1`) — capable of ingesting messy confidential industrial documents (scanned PDFs, handwritten notes, stamped reports, **P&ID engineering drawings**, multi-sheet workbooks, SOPs, manuals, and correspondence) and producing **verified deliverables** (`.docx`, `.xlsx`, `.pptx`, Python calculation logs) with **tamper-evident proof that `external_calls == 0`**.

### 1.2 Aligning the Jam with AI Baseline With Sovereign MRPL 26117
The Jam with AI diagram captures the **minimum production-grade OCR skeleton**:
`Upload → Store original → Prepare pages → Route (Native | Cheap OCR | VLM OCR) → Validate → (Fail → Retry/Fallback → Escalate → Human Review → Corrected Results → Re-validate) | (Pass → Save results) → Assemble → Save results → Search/RAG/Apps`, wrapped by `Evaluation + Observability`.

Our sovereign industrial reality **adds 6 mandatory layers** the baseline diagram omits:
1. **Zero-Egress Air-Gap Enforcement:** `--network none` workers, `HF_HUB_OFFLINE=1`, `TRANSFORMERS_OFFLINE=1`, `DO_NOT_TRACK=1`, live `lc-sovereignty` counters proving `external_calls == 0`.
2. **Engineering Drawing / P&ID Geometry:** Overlapping `1024×1024` (15% overlap, `max_tiles=24`) tiling with coordinate deduplication and `(tile_id, bbox)` provenance.
3. **RBAC & Classification Propagation:** Server-side JWT `user_role` (`admin` / `engineer` / `reviewer`) and document classification (`public` / `internal` / `confidential` / `restricted`) enforced fail-closed across OCR → blob storage → human review → RAG retrieval.
4. **Hardware-Aware Swap-Lock Scheduling:** Routing OCR and VLM calls through `lc-router` and `config/profiles/*.yaml` (`single_active_heavy` on `metal-24gb` / `cuda-8gb` / `cuda-24gb` vs `concurrent_resident` `vLLM V1` on `cuda-48gb` / `cuda-80gb`).
5. **End-to-End Provenance Into Deliverables:** Every cited fact carries `(doc_id, blob_sha256, page_no, route_tier, engine, quality, tile_id, bbox)` all the way into `CitationDrawer.tsx` and `.docx`/`.xlsx`/`.pptx` outputs.
6. **Hash-Chained Compliance Audit:** Every upload, OCR run, VLM escalation, human correction, approval, and indexing decision appends to `lc-audit`'s tamper-evident SHA-256 JSONL chain.

---

## 2. Goals, Non-Goals & Anti-Goals

### Goals
- Fix every **correctness, security, concurrency, and silent data-loss bug** across all 10 data pipelines (detailed in Section 4).
- Implement the **full 11-node Production OCR loop** cleanly inside our existing Rust (`lc-server` / `lc-router` / `lc-policy` / `lc-audit` / `lc-sovereignty`) + pure-stdlib Python JSON-RPC workers + SQLite FTS5/optional `pgvector` + React UI architecture.
- Guarantee **zero silent truncation**, **zero silent quality downgrade**, **zero un-audited mutations**, and **zero global daemon lockups**.
- Add an **offline golden evaluation harness** (`testing/eval/`) measuring CER/WER, equipment tag recall, table fidelity, and RAG `recall@5`.

### Non-Goals
- No cloud OCR/VLM fallback (Azure Doc Intelligence, Gemini, GPT-4o, Textract, etc.).
- No external CDN, Google Fonts, SaaS telemetry, or online package downloads at runtime.
- No replacement of the Rust daemon or introducing heavy orchestrators (Celery/Redis/Kafka/Temporal) — bounded `std::thread` jobs + SQLite state suffice for on-prem single-node and 10-user LAN deployments.
- No removal of existing insurance/legal test classifiers while `test_rag_analytics.py` relies on them (taxonomy becomes pluggable instead).

### Anti-Goals (Failure Even If It "Works")
- Returning `qa_verified: true` for empty, truncated, or unvalidated OCR output.
- Allowing a VLM escalation to overwrite a higher-scoring cheap OCR result silently.
- Holding `Mutex<AppState>` across Python subprocesses or LLM HTTP calls.
- Bypassing `lc-policy`, `lc-router`, or `lc-audit` from any OCR/RAG mutation route.

---

## 3. Approaches Considered

| Approach | Summary | Tradeoffs | Decision |
| :--- | :--- | :--- | :--- |
| **A. Patch in-place (minimal bug fixes only)** | Fix `state.lock()`, `qa_verified`, and 12 MiB cap; skip blob store and human review. | Fast, low diff — but fails the Production OCR baseline (no replayable originals, no quarantine/human-review loop, no OCR provenance, no eval harness). | Rejected |
| **B. External queue/microservice stack (Celery + Redis + MinIO + Postgres mandatory)** | Heavy enterprise microservice rewrite. | Violates zero-dependency MacBook M4 Pro / laptop simplicity and inflates air-gapped Docker bundle for MRPL demos. | Rejected |
| **C. Sovereign Spine Extension (Recommended)** | Extend existing Rust `lc-server` (unlocked `std::thread` jobs reusing `cancel_flags`), pure-stdlib Python workers, additive SQLite migrations (`ocr_blobs`, `ocr_documents`, `ocr_pages`, `ocr_jobs`) with parameterized `pgvector` parity, and React review UI. | Reuses 100% of existing working stack, keeps offline laptop & CUDA server profiles clean, unlocks full replay/quarantine/audit/eval with zero new runtime dependencies. | **Selected (Proposed)** |

---

## 4. Architecture & End-to-End 10-Pipeline Data Flow

```mermaid
flowchart TD
    UI["React UI (OcrPage / KnowledgePage / AuditPage)"] -->|"HTTP <= 70 MiB JSON or binary upload"| AUTH["lc-server: JWT Auth + lc-policy RBAC + Classification"]
    AUTH -->|"202 Accepted (outside state.lock)"| JOB["Bounded Background Job Runner (cancel_flags)"]
    JOB --> P1["P1: Upload & Magic-Byte Validate (PDF/PNG/JPG/TIFF/HEIC/WebP)"]
    P1 --> P2["P2: Immutable Content-Addressed Store (ocr_blobs SHA-256)"]
    P2 --> P3["P3: Prepare Pages (stream 1 page @ 250 DPI, HEIC->PNG, P&ID 1024x1024 tiles)"]
    P3 --> P4["P4: 3-Tier Route via lc-router + profile YAML (Native | Cheap OCR | VLM)"]
    P4 --> P5["P5: Validate Gate (quality + tag/table/repetition checks, keep-best + retry/backoff)"]
    P5 -->|"Pass"| P7["P7: Assemble & Normalize (page order, tile coords, tag regex {2,5}, truncated flag)"]
    P5 -->|"Fail after retries"| P6["P6: Quarantine -> Human Review UI (RBAC edit) -> Re-validate"]
    P6 -->|"Corrected text"| P5
    P7 --> P8["P8: Atomic Persist (ocr_documents/ocr_pages + documents/chunks/FTS5 + embeddings)"]
    P8 --> P9["P9: Hybrid Search / RAG (BM25 + vector RRF + RBAC + page/tile/bbox citations)"]
    P9 --> APPS["Deliverables (.docx / .xlsx / .pptx) + CitationDrawer"]
    P1 & P4 & P5 & P6 & P8 -.->|"Telemetry + zero-egress counters"| P10["P10: lc-audit SHA-256 Chain + lc-sovereignty + Offline Eval Harness"]
```

### Complete Audit of All 10 Data Pipelines (Verified Defects vs Target Design)

| # | Pipeline | Verified Defect in Current Repo | Target Production Behavior |
| :--- | :--- | :--- | :--- |
| **P1** | **Upload & Validation** | `routes.rs:268-270` caps HTTP at **12 MiB** UTF-8 JSON (~8.9 MiB raw base64); `KnowledgePage.tsx:592` allows `10 MB` raw (fails HTTP 400); `OcrPage.tsx` has **no** check; `validate_upload_header` not auto-called & misses HEIC/WebP; `handle_run_worker` skips `user_role` for `ocr`; `policy_tool_for_worker` maps RAG mutations to read-safe `kb.search`; `Decision::Ask` treated as allow; `ingest-folder` skips `lc_policy::evaluate`. | Aligned **50 MB raw** cap (`70 MiB` JSON body ceiling or raw upload), auto-run magic-byte check incl. HEIC/WebP, inject JWT `user_role` into **all** workers, distinct `kb.write`/`kb.delete`/`kb.clear` policy tools, `Decision::Ask` returns `409 approval_required`, classification tiers added to `config/policy.yaml`. |
| **P2** | **Original Storage & Lineage** | `backend/ocr/repository.py` is a `TODO(M2)` stub; uploads & temp PNGs deleted immediately; RAG keeps `source_path` ref only. | Content-addressed `data/ocr_blobs/<sha256[:2]>/<sha256>.<ext>` + `ocr_blobs` SQLite table with dedupe, SHA-256 verify, and `last_accessed_at` for retention pruning. |
| **P3** | **Page Preparation & Tiling** | `route_request` (`routes.rs:319`) holds `state.lock()` across `wait_with_output()` (no timeout/stdout cap); `max_pages=10` silently drops pages 11+; `build_pid_tiles` unwired; DPI mismatch (`250` vs `200`). | Unlock `state.lock()` before spawning worker; subprocess timeout + kill-on-timeout + stdout cap; `max_pages=0` means all pages (paginated); wire `build_pid_tiles` (`max_tiles=24`) to live OCR; standardize `DEFAULT_OCR_DPI = 250`; keep temp PNG cleanup per page. |
| **P4** | **3-Tier Routing & Swap-Lock** | `_render_and_extract_pdf` ignores `route_page` and native text; `OcrPage.tsx` hardcodes `glm-ocr:q8_0`; Rust `ModelRole` (`profile.rs:22-28`) lacks `Ocr`/`Heavy`; CUDA profiles omit `ocr`/`heavy`/`is_heavy`; Python bypasses `lc-router`. | `lc-router` owns `ModelRole::Ocr` & `ModelRole::Heavy`, reads `config/profiles/*.yaml`, enforces `single_active_heavy` swap serialization on `metal-24gb`/`cuda-8gb`/`cuda-24gb`, passes resolved model IDs into Python workers; native-text PDF extraction runs first before invoking OCR/VLM. |
| **P5** | **Validation & Retry/Fallback** | `worker_runner.py:106` defaults `qa_verified = True` even when OCR omits it; VLM **unconditionally overwrites** cheap OCR even when lower-scoring; **0 retry loops** anywhere. | Fail-closed `qa_verified = False` default for `ocr` unless explicitly verified; quality gate combines normalized confidence + empty/repetition/garble checks + table integrity; keep-best comparison (`vlm` replaces `ocr` only if score improves or resolves missing structure); exponential backoff retry (`max_retries=2`) for transient Ollama errors. |
| **P6** | **Quarantine & Human Review** | **Completely missing** (only agent/tool plan approvals exist). | Pages failing `P5` enter `review_status = 'quarantined'` in `ocr_pages`; UI shows page list + editable text + quality reason; authorized role edits & submits → re-runs `P5` validation → sets `approved` → eligible for RAG indexing; logs reviewer & hash-chained audit event. |
| **P7** | **Assembly & Normalization** | `_TAG_RE` (`{2,5}` in `ocr/service.py:54`) vs `EQUIPMENT_TAG_PATTERN` (`{2,4}` in `rag/service.py:18`); silent `200,000`-char tail truncation in `ingest_queue.py` & `KnowledgePage.tsx`; no tile-coord preservation. | Single `backend/shared/ocr_constants.py` with `EQUIPMENT_TAG_REGEX = r"\b[A-Z]{2,5}-\d{2,4}[A-Z]?\b"`; explicit `truncated: bool` flag propagated from worker → DB → UI banner; page + tile metadata retained into chunking. |
| **P8** | **Persistence & Indexing** | `pgvector_v1.sql` hardcodes `vector(768)` while CUDA profiles use `1024`-dim `BAAI/bge-m3`; `_extract_via_ocr` drops provenance before `upsert_document`; silent `except` swallows embedding/FTS/parser failures. | Additive SQLite migrations (`ocr_blobs`, `ocr_documents`, `ocr_pages`, `ocr_jobs`, plus nullable `ocr_engine`, `ocr_quality`, `tile_id`, `bbox_json` on `document_chunks`); parameterized `vector({dim})` in `pgvector_v1.sql`; retry/backoff on `/api/embed`; structured warnings (never silent drop) when `embedded=0` or parser falls back. |
| **P9** | **Hybrid Retrieval & Citations** | `OcrPage.tsx` flattens multi-page output to `ocr-{fileName}.md`, destroying per-page/tile provenance; `analytics.py` hardcodes insurance classifiers. | Index directly from `ocr_documents` / `ocr_pages` via `POST /api/ocr/docs/:id/index`, carrying `(doc_id, page_no, tile_id, bbox_json, ocr_engine, ocr_quality)` into `CitationDrawer`; preserve insurance classifiers behind domain check so `test_rag_analytics.py` stays green. |
| **P10** | **Telemetry, Audit & Eval** | `AuditPage.tsx:76` reads `evt.timestamp` instead of `timestamp_ms`; `AppState::append_audit` (`lib.rs:163-169`) swallows write failures; `handle_run_worker` skips `egress.record_local_allowed()`; no OCR/RAG eval harness. | Fix `AuditPage.tsx` to render `timestamp_ms` (fallback `timestamp`); return/flag audit persistence failures cleanly; emit `ocr_page_completed`/`ocr_quarantined`/`ocr_corrected`/`ocr_indexed` telemetry (`engine`, `quality`, `escalated`, `retries`, `latency_ms`, `tokens_out`) + egress counters; add offline `testing/eval/` golden runner. |

---

## 5. Hardware Profile Alignment

> **Senior AI/RAG Production Bar (added from `rag-senior-reviewer` audit #19):**
> Beyond fixing `P1`–`P10`, production RAG quality requires:
> - **Structure-preserving, contextual chunking:** repeat Markdown table headers + separator rows on splits, never cut mid-row, preserve consecutive headings, prepend `[doc_title | section_path | page_no]` context, add controlled chunk overlap.
> - **Embedding space isolation & backfill:** track both `embedding_model` and `embedding_dim` per chunk (filter before cosine similarity to prevent 768↔1024 crashes), inject `profile_embed_model`/`profile_embed_base_url` from `lc-router` into `rag`, add `math.isfinite`/zero-norm guards, and never permanently skip `embedded=0` or stale-model docs when `skip_if_unchanged=True`.
> - **Hybrid retrieval calibration & abstention:** case-insensitive word-boundary tag boosting (`PSV-10` must NOT boost `PSV-101`), keep single-digit industrial unit IDs (`"Train 1"`, `"Unit 2"`), apply RBAC filtering **before** `LIMIT top_k` (never post-filter starvation), and emit explicit `low_confidence` / abstention when best cosine/BM25 score falls below threshold.
> - **Strict OCR→RAG integrity:** link `documents.ocr_doc_id` + `documents.blob_sha256` (hash of original binary, not `raw_text`), hard-block indexing of `quarantined`/`rejected` pages, purge/flag stale chunks on re-OCR or human correction, and chunk per tile (or preserve span offsets) for `tile_id`/`bbox_json` attribution.
> - **SQLite WAL & memory safety:** enable `PRAGMA journal_mode = WAL`, avoid running `_ensure_fts5` double `COUNT(*)` on every `_connect()`, and cap/stream vector loading with clean SQL aggregates (`COUNT(*)`) for stats.

| Profile | Backend | `swap_policy` | `ocr` Model | `vision` Escalation | `embedder` (dim) | Concurrency |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `metal-24gb` | `metal` / Ollama | `single_active_heavy` | `glm-ocr:q8_0` (`is_heavy: false`) | `qwen3.5:9b` | `nomic-embed-text` (768) | 1 |
| `cuda-8gb` | `cuda` / Ollama | `single_active_heavy` | `glm-ocr:q8_0` (`is_heavy: true`) | `qwen3.5:9b` | `nomic-embed-text` (768) | 1 |
| `cuda-24gb` | `cuda` / vLLM V1 | `single_active_heavy` | Add explicit `ocr` role (`glm-ocr` / VLM-routing) | `Qwen/Qwen2.5-VL-7B-Instruct-AWQ` | `BAAI/bge-m3` (1024) | 2 |
| `cuda-48gb` | `cuda` / vLLM V1 | `concurrent_resident` | Add explicit `ocr` role | `Qwen/Qwen2.5-VL-7B-Instruct-AWQ` | `BAAI/bge-m3` (1024) | 12 |
| `cuda-80gb` | `cuda` / vLLM V1 | `concurrent_resident` | Add explicit `ocr` role | `Qwen/Qwen2.5-VL-7B-Instruct-AWQ` | `BAAI/bge-m3` (1024) | 32 |

> **Critical Fix:** Update `config/profiles/cuda-{24,48,80}gb.yaml` to declare explicit `ocr` and `is_heavy` fields and align `pgvector_v1.sql` embedding dimension to match the active profile (`768` for Ollama vs `1024` for `bge-m3`).

---

## 6. Locked Calls vs. Open Decisions Requiring User Confirmation

Before executing **any** code task in the companion plan, please confirm these 5 decisions (proposed defaults shown in **bold**):

1. **Domain priority:** Keep existing insurance classifiers passing (`test_rag_analytics.py`) while making **MRPL refinery docs** (P&IDs, SOPs, datasheets, 5-letter tags) first-class — **Yes (proposed)**, or retire insurance classifiers?
2. **Original file retention:** Store full raw immutable binary blobs under `data/ocr_blobs/` (deduped by SHA-256, configurable disk cap) — **Yes (proposed)**, or keep `source_path` + `sha256` references only?
3. **Human review RBAC:** Allow **`engineer` and `admin`** to edit/approve quarantined OCR pages (`reviewer` stays read-only per `config/policy.yaml`) — **Yes (proposed)**, or grant `reviewer` edit rights on quarantined OCR pages?
4. **Primary demo hardware:** Optimize verification order for **`metal-24gb` / `cuda-8gb` first** (`single_active_heavy`), then CUDA `vLLM V1` profiles (`cuda-48gb`/`80gb`) — **Yes (proposed)**, or prioritize Linux CUDA `vLLM V1` first?
5. **Upload size limit:** Raise Rust `lc-server` body limit to **70 MiB** (so **50 MB raw** base64 uploads match Python's `MAX_FILE_BYTES == 50MB` test assertion in `test_rag_ingest.py:211`) — **Yes (proposed)**, or add streaming multipart upload immediately?
