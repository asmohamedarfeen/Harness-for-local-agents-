# Plan: KB Bulk Folder Ingest Failure Audit, Fix & Failure-Reason UI

**Date:** 2026-12-27  
**Goal:** Fix all 3 root causes that made 30/125 PDFs fail during bulk folder ingest (`job-1798372836292-7fcd18` on `/Users/asmohamedarfeen/Downloads/Policy Document 1`), AND redesign the **Recent Ingest Jobs** error view to clearly categorize, summarize, and explain *why* each file failed (without truncating messages).

**Non-Goals:**
- Do not modify `rust_daemon` (no Rust changes needed for this fix).
- Do not break offline / zero-egress behavior or pure-stdlib fallback when optional PDF libraries (`pymupdf` / `pypdf` / `pdftotext`) are absent.
- Do not remove the OCR fallback checkbox (keep user control, change default to `true`).

---

## 1. Audit Findings (Verified Against `data/localcodex.db` & Actual Files)

Job `job-1798372836292-7fcd18`: **125 total**, **95 indexed**, **0 dedup skipped**, **30 failed**.

Testing all 30 failed files locally with `pymupdf` (`fitz`) + leading-preamble strip:
- **23 / 30 files have FULL selectable text** (up to 287,308 chars / 78–133 pages!).
- **7 / 30 files are genuinely scanned / image-only PDFs** (`0` selectable chars, 74 pages total) and need local OCR (`glm-ocr:q8_0` is already installed in Ollama).
- **0 / 30 files are corrupted.**

| # | Root Cause | Count | Evidence | Fix |
| :--- | :--- | :---: | :--- | :--- |
| **1** | **Naive pure-stdlib PDF extractor** fails on owner-encrypted (empty user password) and modern-encoded PDFs | **18** | `backend/rag/extractors.py` only uses regex + `zlib.decompress` — cannot authenticate empty-password `/Encrypt` PDFs or decode CMap / object streams. `pymupdf`, `pypdf`, `pdfplumber`, `pdftotext` are all installed locally. | Add a local offline PDF extraction chain in `extract_pdf_text`: (1) strip leading preamble if `%PDF-` is within first 1024 bytes, (2) try `pymupdf` (`fitz`, authenticating `""` if encrypted), (3) fallback to `pypdf`, (4) fallback to `pdftotext` CLI, (5) fallback to existing pure-stdlib regex/zlib extractor. |
| **2** | **Strict `%PDF` start-of-file check** rejects valid PDFs with portal preamble bytes | **4** | All 4 `OG-24-1501-8403-00000*.pdf/.PDF` files are valid 78-page PDFs with 117 bytes of whitespace + `<!--newly added || ...` before `%PDF-` (PDF spec §7.5.2 allows `%PDF-` within the first 1024 bytes). | Scan first `1024` bytes for `b"%PDF"` in `extract_pdf_text` (and `validate_upload_header` in `backend/ocr/service.py`) and slice from that offset. |
| **3** | **25 MB cap too tight** (vs 50 MB in `ocr/service.py`) | **1** | `OPG - SLP Petition (30.07.2024).pdf` is `38,115,869` bytes (36.35 MB, 133 pages, 191,546 selectable chars) vs `MAX_FILE_BYTES = 25 * 1024 * 1024`. | Raise `MAX_FILE_BYTES` in `backend/rag/ingest_queue.py` to `50 * 1024 * 1024` (50 MB) to match `ocr/service.py`. |
| **4** | **Scanned PDFs + `OCR fallback` defaulted OFF in UI** | **7** | `KnowledgePage.tsx` initializes `ocrFallback` to `useState(false)` even though the backend defaults to `ocr_fallback=True`. `glm-ocr:q8_0` is available locally in Ollama. | Default `ocrFallback` to `true` in `KnowledgePage.tsx` so scanned/image-only PDFs automatically route through local OCR when enabled. |
| **5** | **Error UI hides *why* files failed** | UX | `ingest_queue.py` stores only `{file, error}` without a structured reason code/label/hint or breakdown counts. `KnowledgePage.tsx` renders truncated single-line dark-console text (`className="truncate"`). | Add structured classification (`code`, `label`, `hint`) + `reason_summary` counts in `ingest_queue.py` (backward-compatible with legacy `{file, error}` entries in SQLite), update TS types, and redesign the error panel in `KnowledgePage.tsx` with grouped reason pills (clickable to filter), full non-truncated wrapped messages, and actionable hints. |

---

## 2. Parallel Subagent Execution Plan (Disjoint File Ownership)

| Slice | Subagent Effort | Owned Files | Forbidden Files | Deliverable |
| :--- | :--- | :--- | :--- | :--- |
| **Slice A — PDF Extractor & OCR Header** | `medium` (`inherit`) | `backend/rag/extractors.py`, `backend/ocr/service.py` | `backend/rag/ingest_queue.py`, `frontend/*` | `%PDF-` preamble scan (first 1024 bytes), offline multi-backend PDF extraction (`pymupdf` with empty-password auth → `pypdf` → `pdftotext` → stdlib fallback), keep `validate_upload_header` accepting `%PDF-` within first 1024 bytes. |
| **Slice B — Ingest Queue Limits & Structured Failure Reasons** | `medium` (`inherit`) | `backend/rag/ingest_queue.py`, `testing/backend/unit/test_rag_ingest.py` | `backend/rag/extractors.py`, `backend/ocr/service.py`, `frontend/*` | Raise `MAX_FILE_BYTES` to 50 MB; classify every failure into `{file, error, reason, reason_label, hint}` (`scanned_or_no_text`, `invalid_pdf`, `encrypted_pdf`, `file_too_large`, `ocr_disabled`, `ocr_failed`, `unsupported_format`, `extraction_error`); enrich legacy DB error rows on decode; attach `error_breakdown` counts to job payloads; add unit tests for preamble PDFs, 25–50 MB limit, and structured error classification. |
| **Slice C — KnowledgePage Failure-Reason UI** | `medium` (`inherit`) | `frontend/src/types/api.ts`, `frontend/src/pages/KnowledgePage.tsx` | `backend/*`, `rust_daemon/*` | Default `ocrFallback` to `true`; extend `KbIngestJob` error type with optional `reason`, `reason_label`, `hint`, and `error_breakdown`; redesign the error drawer with summary count pills (filterable by reason), non-truncated wrapped error text, and actionable remediation hints per row (with client-side fallback classification for legacy jobs). |

---

## 3. Verification Plan

1. **Unit tests:** `pytest testing/backend/unit/test_rag_ingest.py testing/backend/unit/test_ocr_rag.py`
2. **Real-world dry check on the 30 previously-failed PDFs:** Verify `extract_pdf_text` now succeeds on all **23/23** text-bearing PDFs (including the 4 preamble PDFs, 18 encrypted/complex PDFs, and the 36.35 MB SLP Petition).
3. **Frontend build:** `cd frontend && npx tsc --noEmit && npm run build`
4. **Live re-ingest test (optional / user-triggered):** User can re-run Bulk Folder Ingest on `/Users/asmohamedarfeen/Downloads/Policy Document 1` in the live UI — 95 existing docs dedup-skip, 23 newly index immediately, and the remaining 7 scanned PDFs either OCR-index (if OCR fallback is checked) or clearly show `Scanned / No Text Layer` with the hint to enable OCR fallback / use OCR Studio.

---

## 4. Rollback Plan
All changes are isolated to 4 backend files (+ tests) and 2 frontend files, zero schema migrations required (JSON `errors_json` remains backward-compatible with old `{file, error}` rows). Revert with `git checkout -- <files>` if needed.
