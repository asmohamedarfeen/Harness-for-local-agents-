# Implementation Plan: Stage 4 (Python Specialist Workers & Rust↔Python RPC Bridge)

> **Date:** 2026-12-25 · **Target Branch:** `feat/stage-4-python-workers` (off `feat/stage-3-cli` / `v0.4.0`)  
> **Version Target:** `0.4.0` → `0.5.0` *(minor milestone: industrial OCR/P&ID, Hybrid RAG, Sandbox, DOCX/XLSX QA + worker bridge)*  
> **Roadmap Ref:** [docs/stages.md](../stages.md) · [contracts/workers/worker_rpc.schema.json](../../contracts/workers/worker_rpc.schema.json) · [PRD.md](../../PRD.md)  
> **Constraint:** Offline-first — core logic & tests run with **pure Python stdlib**; optional heavy libs (`pymupdf`, `docling`, `paddleocr`, `python-docx`, `openpyxl`, `libreoffice`) plug in cleanly behind capability checks so every test passes offline even before optional wheels are installed.

---

## 1. Goal & Non-Goals

### Goal
Turn the 4 Python specialist modules (`ocr`, `rag`, `sandbox`, `deliverables`) into **real, callable, contract-validated workers** matching `contracts/workers/worker_rpc.schema.json`, add a minimal **Python worker RPC runner** (`backend/worker_runner.py`), and add a **Rust supervisor bridge** inside `lc-server` (`POST /api/workers/run`) so `lc-cli` and `lc-server` can execute end-to-end industrial workflows offline.

### Non-Goals
- **No** React Web UI yet (**Stage 5**).
- **No** mandatory Redis/Celery or external cloud OCR/embedding APIs.
- **No** destructive removal of legacy Python control-plane stubs until Stage 4 verification passes (safe cleanup step at the end or separate chore commit).

---

## 2. Exact Components & Files Impacted

### Slice 1 — `backend/ocr/` + `backend/rag/` (Multimodal Ingestion & Hybrid Search)
- **`backend/ocr/tiler.py`:** Pure-math **overlapping P&ID tile splitter** (`1024×1024 px`, `15%` overlap default), tile coordinate calculator, and **tag deduplicator** (`PT-101`, `FCV-204`, etc.) merging overlapping detections with bounding/tile provenance.
- **`backend/ocr/service.py`:** Magic-byte MIME validator (PDF/PNG/JPEG/TIFF), file-size & page-count guard (anti-PDF-bomb on 24 GB M4 Pro), digital-vs-scanned routing decision (`confidence < 0.80` → `vision` VLM escalation), and structured `ocr_extract.json` output.
- **`backend/rag/service.py`:** Semantic chunker preserving table blocks, tag IDs, and section headers + **Reciprocal Rank Fusion (RRF)** combining **BM25 lexical score** (exact equipment tag/SOP ID match) with **vector cosine similarity** (pure Python math in-memory fake/default, ready for `pgvector` + `tsvector` in prod).

### Slice 2 — `backend/sandbox/` + `backend/deliverables/` (Math Sandbox & Verified Artifacts)
- **`backend/sandbox/service.py`:** Hardened isolated Python calculation executor enforcing timeout, memory/CPU caps, blocked network imports/calls, and Docker `--network none` command builder (`--cap-drop ALL`, `no-new-privileges`, read-only rootfs) + step-by-step stdout/stderr capture & unit verification helper.
- **`backend/deliverables/service.py`:**
  - `.docx` Approval Note builder (MRPL structured payload → real `.docx` via `python-docx` when installed, or valid OOXML minimal `.docx` zip writer using pure stdlib `zipfile`!).
  - `.xlsx` Calculation Summary builder (real **live Excel formulas**, never hardcoded totals, via `openpyxl` when installed or valid minimal OOXML `.xlsx` zip writer).
  - **QA Verifier:** Scans sheet formulas for `#REF!`, `#DIV/0!`, `#VALUE!`, `#NAME?`, `#N/A`, runs headless LibreOffice PDF conversion when available, computes **SHA-256 seal** on every verified artifact.

### Slice 3 — RPC Bridge (`backend/worker_runner.py` + `lc-server` endpoint)
- **`backend/worker_runner.py`:** Reads a single JSON `WorkerRequest` from `stdin` (validated against `contracts/workers/worker_rpc.schema.json`), dispatches to `ocr` / `rag` / `deliverables` / `sandbox`, writes a single JSON `WorkerResponse` to `stdout` (`trace_id`, `task_id`, `status`, `qa_verified`, `artifact_path`, `sha256`, `result`).
- **`rust_daemon/crates/lc-server/`:** Add worker dispatch hook (`POST /api/workers/run`, RBAC-protected, `lc-policy` gated, `lc-audit` logged, spawning `python3 -m backend.worker_runner` via `std::process::Command` with piped JSON stdin/stdout!).

---

## 3. Parallel Subagent Allocation

| Slice | Effort | Owned Paths | Forbidden Paths |
| :--- | :--- | :--- | :--- |
| **Slice 1 (`ocr` + `rag`)** | **`medium`** | `backend/ocr/**`, `backend/rag/**`, `testing/backend/unit/test_ocr_rag.py` | `backend/sandbox/**`, `backend/deliverables/**`, `rust_daemon/**` |
| **Slice 2 (`sandbox` + `deliverables`)** | **`medium`** | `backend/sandbox/**`, `backend/deliverables/**`, `testing/backend/unit/test_sandbox_deliverables.py` | `backend/ocr/**`, `backend/rag/**`, `rust_daemon/**` |
| **Slice 3 (RPC Runner + Tests)** | **`medium`** *(after Slices 1 & 2)* | `backend/worker_runner.py`, `testing/backend/integration/test_worker_rpc.py`, `rust_daemon/crates/lc-server/**` | `backend/ocr/**`, `backend/rag/**`, `backend/sandbox/**`, `backend/deliverables/**` |
| **Parent Integration** | Parent | `docs/STRUCTURE.md`, `docs/stages.md`, `VERSION`, `CHANGELOG.md`, `docs/VERSION_LEDGER.md`, full verification & tag `v0.5.0` | — |

---

## 4. Verification Plan (Stage 4 Exit Gate)
- `python3 -m unittest discover -s testing/backend/unit -v` (existing 7 + new OCR/tiling/RRF/sandbox/deliverables/QA tests all green)
- `python3 -m unittest discover -s testing/backend/integration -v` (end-to-end `WorkerRequest` → `backend/worker_runner.py` → `WorkerResponse` with SHA-256 & `qa_verified: true`)
- `python3 -m unittest discover -s testing/contracts -v` (4/4 green)
- `cd rust_daemon && cargo test --offline` (all 8 crates green, zero warnings)
- `python3 scripts/verify_no_secrets.py && python3 scripts/verify_no_egress.py`

---

## 5. Version & Rollback Plan
- **Branch:** `feat/stage-4-python-workers` (off `v0.4.0`)
- **Version Bump:** `0.4.0` → `0.5.0`
- **Tag:** `git tag -a v0.5.0 -m "release(v0.5.0): Stage 4 Python specialist workers and RPC bridge"`
- **Safe Rollback:** `git checkout v0.4.0`
