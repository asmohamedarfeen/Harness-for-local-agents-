# Session 4 Log — KB Pipeline Recovery, Corpus-Aware Reasoning, Analytics & Self-Healing Retry (`v4.1.0`)

**Date:** 2026-12-27  
**Branch:** `main`  
**Previous Commit:** `a6f7479`  
**Version:** `4.0.0` → `4.1.0`

---

## Summary of Changes

### 1. KB Native Folder Picker & Admin-Only Clear KB
- **Native OS Folder Chooser:** `POST /api/kb/pick-folder` (unlocked in `routes.rs`) reusing `pick_folder_native_with_prompt()` in `workspace.rs` without overwriting `state.workspace_root`. Replaced typed path input in `KnowledgePage.tsx` with a read-only display, clear button, and **Choose Folder** / **Change** button.
- **Clear Knowledge Base:** Added transactional `clear_knowledge_base(include_jobs=True)` in `backend/rag/store.py`, `clear_kb` action in `backend/rag/service.py` (admin-only), `DELETE /api/kb` in `routes.rs` (403 for non-admin, writes `kb_cleared` audit event), `clearKnowledgeBase()` in `frontend/src/services/api.ts`, and **Clear KB** button + inline two-step confirmation bar in `KnowledgePage.tsx`.

### 2. Bulk Folder Ingest Failure Audit & Fix (`95/125` → `125/125` Indexed, `0` Failed)
- **Plan:** [`docs/plans/2026-12-27-kb-folder-ingest-fix.md`](../plans/2026-12-27-kb-folder-ingest-fix.md)
- **PDF Extractor (`backend/rag/extractors.py`):** Scans first 1,024 bytes for `%PDF-` (recovers 4 portal-preamble PDFs) and chains offline engines: `pymupdf` (empty-password auth) → `pypdf` → `pdftotext` → stdlib fallback (recovers 18 encrypted/modern PDFs).
- **OCR Header (`backend/ocr/service.py`):** Allows `%PDF-` within first 1,024 bytes.
- **Size Limit & Error Classification (`backend/rag/ingest_queue.py`):** Raised `MAX_FILE_BYTES` to `50 MB` (recovers 36.35 MB SLP Petition); added `classify_ingest_error()` (9 reason codes), legacy row enrichment on read, and `error_breakdown` counts. Skips OCR on true password-protected PDFs.
- **Failure-Reason UI (`frontend/src/pages/KnowledgePage.tsx`, `frontend/src/types/api.ts`):** Defaulted `ocrFallback` to `true`; redesigned expanded error panel with clickable reason filter pills, remediation hint banner, scrollable non-truncated rows, and reason badges.

### 3. KB Chat Intelligence Upgrade (Keyword-Matching → Corpus-Aware Reasoning)
- **Audit Report:** [`docs/KB_CHAT_INTELLIGENCE_AUDIT.md`](../KB_CHAT_INTELLIGENCE_AUDIT.md)
- **Plan:** [`docs/plans/2026-12-27-kb-chat-intelligence-upgrade.md`](../plans/2026-12-27-kb-chat-intelligence-upgrade.md)
- **RAG Backend (`backend/rag/store.py`, `backend/rag/service.py`):**
  - Added English + meta-query `STOPWORDS` to `_sanitize_fts5_query` and `bm25_scores` (eliminated 72% DB stopword flooding).
  - Added chunk deduplication, per-document diversity cap (`max_per_doc=2` with second-pass fill), and `source_path`/`folder`/`doc_type` metadata on hits.
  - Added `kb_overview` live folder-taxonomy manifest action.
  - Fixed `chunk_document()` oversize block splitting to honor `max_chars=900`.
- **Rust Daemon & Profile (`config/profiles/metal-24gb.yaml`, `routes.rs`, `agent.rs`):**
  - Enabled `think: true` on `planner` (`qwen3.5:9b`) and streamed Ollama `"thinking"` deltas wrapped as `<think>...</think>`.
  - Added `KB_GROUNDING_SYSTEM_PROMPT`, `is_kb_meta_query()`, `[KB_OVERVIEW]` injection, `top_k` `12` (meta) / `10` (standard), and `18,000`-char `[KB_CONTEXT]` budget.
  - Added `kb.overview` and `kb.list_docs` tools in Agent Mode.
- **Frontend Trace & Citations (`WorkbenchPage.tsx`, `RunTracePanel.tsx`):**
  - Split hits into **cited** (green dot) vs collapsible **`Retrieved (N) for context`** (gray dot).
  - Fixed misleading Direct Chat trace labels and stopped sending stale `kb_department` when `useKb` is disabled.

### 4. Self-Healing Agent/Stream Retry & Error UX
- **Plan:** [`docs/plans/2026-12-27-agent-stream-retry-recovery-plan.md`](../plans/2026-12-27-agent-stream-retry-recovery-plan.md)
- **Rust Daemon (`agent.rs`, `routes.rs`):**
  - Added `parse_http_response()` (status checks + chunked transfer decoding), 30 s write / 180 s read timeouts, UTF-8 lossy reads, concise error parsing, and `done_reason` tracking.
  - Added `call_ollama_chat_with_retry()` (up to 2 retries, `500 ms` / `1500 ms` backoff) and automatic `think: false` recovery for thinking-only/empty-content replies.
  - Added partial-success preservation (summary of completed tools/files saved to history, `"failed"`/`"error"` on `task_completed`).
  - Hardened `handle_stream_chat` with 1 transient retry before content streams + `think: false` recovery on empty visible reply.
- **Frontend (`WorkbenchPage.tsx`, `RunTracePanel.tsx`):**
  - Added `formatRunError()` with collapsible **Technical details** + **Copy**, one-click **Retry** buttons, amber **Partial progress saved before error** banners, and `task_completed` error handling.

### 5. Deterministic KB Analytics Engine & Agent Grounding Guardrails
- **Plan:** [`docs/plans/2026-12-27-deep-kb-research-and-dashboard-plan.md`](../plans/2026-12-27-deep-kb-research-and-dashboard-plan.md)
- **Analytics Engine (`backend/rag/analytics.py`, `backend/rag/service.py`):** Computes exact mutually exclusive categories summing strictly to `total_documents`, extracts `insurer`, `policy_number`, `vehicle_reg`, `period`, `financial_year`, `sum_insured`, and reports unindexed `.zip` warnings (~159 ms across 125 docs).
- **Agent Grounding (`agent.rs`):** Added `kb.analytics` tool, parsed `use_kb`/`kb_department` in `handle_agent_run` to pre-inject `[KB_OVERVIEW]`, and added hard guardrails banning approximate `40+` counts, unverified acronym guesses, and external CDN URLs.

### 6. Sizing Documentation
- Added [`docs/DEPLOYMENT_SIZING_10_USERS_24x7.md`](../DEPLOYMENT_SIZING_10_USERS_24x7.md) covering 10-member 24×7 compute, concurrency, Apple Silicon vs NVIDIA CUDA (`cuda-24gb`/`48gb`/`80gb`), wall power (W / kWh/mo), and cost estimates.

---

## Verification Summary
- **Python unit tests:** `test_rag_analytics.py` + `test_rag_intelligence.py` + `test_rag_ingest.py` + `test_ocr_rag.py` — **all passed**.
- **Rust tests:** `cargo check --package lc-server && cargo test --package lc-server --lib --quiet` — **`47 passed; 0 failed`**.
- **Frontend build:** `cd frontend && npx tsc --noEmit && npm run build` — **passed**.
- **Live BrowserOS neo QA:** Verified `qwen3.5:9b` `<think>` reasoning, exact KB overview answers (`Domain Label: Insurance & Legal`), exact counts (`40` truck policies, `2` legal disputes citing `p.74`/`p.47`), and separated `Retrieved (N) for context` chips.
