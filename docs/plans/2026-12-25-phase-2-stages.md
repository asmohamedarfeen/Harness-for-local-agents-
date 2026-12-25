# Phase 2 Stage-by-Stage Implementation Plan (`v1.2.0` → `v2.0.0`)

> **Companion to:** [`2026-12-25-phase-2-plan.md`](./2026-12-25-phase-2-plan.md) · [`docs/session/session-1.md`](../session/session-1.md)  
> **Rule:** Do not start **Stage N+1** until **Stage N** passes its exit gate and is merged cleanly to `main`.

---

## Stage 1 (P2.1) — Real Token Streaming, Multi-Turn Chat & Artifact Downloads (`v1.2.0`)
**Branch:** `feature/p2-1-streaming-artifacts`  
**Goal:** Replace single-shot blocking responses with real-time token streaming, multi-turn conversations, and direct in-browser file downloads.

### Steps
1. **Rust Control Plane (`rust_daemon/crates/lc-server/src/routes.rs`):**
   - Switch `call_local_ollama()` to `"stream": true` targeting Ollama `/api/chat` (forwarding full `messages[]` array for `conversation_id`).
   - Emit live SSE events: `model_loading`, `thought_delta`, `token_delta`, `file_written`, `egress_snapshot`, `task_completed`.
   - Add `POST /api/tasks/{id}/cancel` to abort active generation cleanly.
   - Add `GET /api/artifacts` (list files in `artifacts/` with size + SHA-256) and `GET /api/artifacts/{id}` (canonical path check blocking `..`, `Content-Disposition: attachment`).
2. **Frontend (`frontend/src/`):**
   - Update `services/api.ts` and `types/api.ts` with `streamTaskEvents()`, `listArtifacts()`, `downloadArtifactUrl()`, `cancelTask()`.
   - Update `WorkbenchPage.tsx` to render multi-turn thread history, stream tokens live, replace timer-estimated steps with real backend events, add **Stop** button, and render **Download** buttons for generated `.html`/`.docx`/`.xlsx`/`.pptx` files.
3. **Tests:**
   - Rust unit tests for path-traversal rejection on `/api/artifacts/{id}` and SSE formatting.
   - Live BrowserOS Neo MCP check: stream `"hi"` (first token `< 1.5s`), send follow-up `"what did I just say?"`, verify download button works.

### Exit Gate
- [ ] `cargo test -p lc-server` green
- [ ] `cd frontend && npm run build` green (0 TS errors)
- [ ] Real streaming + follow-up memory + artifact download verified in browser with `external_calls == 0`
- [ ] Bump `VERSION` to `1.2.0`, update `CHANGELOG.md`, merge to `main`, tag `v1.2.0`

---

## Stage 2 (P2.2) — Autonomous Multi-Step Agent Tool Loop (`v1.3.0`)
**Branch:** `feature/p2-2-agent-tool-loop`  
**Goal:** Enable one prompt to plan, invoke local tools iteratively, ask for approval before mutations, and undo safely.

### Steps
1. **Rust Agent Loop (`rust_daemon/crates/lc-agent/`):**
   - Implement bounded ReAct loop (`max_turns: 12`, repeated-error circuit breaker `3x`, static-first prefix caching).
   - Register JSON tool schemas mapping to existing workers:
     - `kb.search` → `rag:hybrid_search`
     - `ocr.extract` → `glm-ocr:q8_0` / `ocr:plan_pid_tiles`
     - `sandbox.run` → `sandbox:check_safety` + `sandbox:run_calc`
     - `deliverable.docx` → `deliverables:create_approval_note`
     - `deliverable.xlsx` → `deliverables:create_workbook` + `verify_workbook`
     - `file.write_artifact` → `artifacts/<task_id>/...`
   - Enforce `lc-policy` deny-first gate emitting `permission_ask` before mutating calls in `request_review` mode.
   - Snapshot `.shadow_git/` checkpoint before file writes + add `POST /api/tasks/{id}/undo`.
2. **Frontend (`frontend/src/pages/WorkbenchPage.tsx`):**
   - Add collapsible inline **Tool Call Cards** (name, args, policy rule, duration, output).
   - Wire **Approve / Reject** buttons directly to pending `permission_ask` events and add **Undo** button after file edits.
3. **Tests:**
   - Unit test circuit breaker stops at 3 identical failures and policy denies unauthorized `reviewer` tool calls.
   - End-to-end test: single prompt searches `SOP-HEX-04` for `PSV-401` → runs `1.35×` pressure calc in sandbox → drafts sealed `.docx` approval note.

### Exit Gate
- [ ] `cargo test` green across `lc-agent` + `lc-server`
- [ ] Multi-step task completes with ≥ 3 real tool calls + approval gate + downloadable `.docx`
- [ ] Bump `VERSION` to `1.3.0`, update `CHANGELOG.md`, merge to `main`, tag `v1.3.0`

---

## Stage 3 (P2.3) — Durable Storage: PostgreSQL + `pgvector` & SQLite Fallback (`v1.4.0`)
**Branch:** `feature/p2-3-durable-storage`  
**Goal:** Persist conversations, audit hash chains, artifacts, and 768-dim RAG embeddings across restarts.

### Steps
1. **Schema & Migrations (`db/`):**
   - Add Alembic migrations for: `users`, `sessions`, `conversations`, `messages`, `tasks`, `task_events`, append-only `audit_events`, `documents`, `document_chunks` (`vector(768)` HNSW for `nomic-embed-text`), `artifacts`.
   - Provide `LOCALCODEX_DB=sqlite` zero-Docker local fallback for fast demos.
2. **RAG Embeddings (`backend/rag/service.py`):**
   - Call local Ollama `/api/embeddings` (`nomic-embed-text`, 768-dim) during `chunk`/ingest.
   - Upgrade `hybrid_search` to run true BM25 + cosine vector Reciprocal Rank Fusion (RRF).
3. **Persistence Wiring (`lc-server` + `KnowledgePage.tsx`):**
   - Persist `audit_events` on append and verify full SHA-256 chain on startup.
   - Replace `localStorage` document store with server-backed `/api/knowledge/documents` CRUD + embedding status badge (`Embedded · 768-dim`).
4. **Tests:**
   - Restart `lc-server` and confirm conversations, audit chain integrity, and RAG documents remain intact.

### Exit Gate
- [ ] Migrations run cleanly up/down
- [ ] Restart durability verified (chat + RAG + audit chain + artifacts)
- [ ] Bump `VERSION` to `1.4.0`, update `CHANGELOG.md`, merge to `main`, tag `v1.4.0`

---

## Stage 4 (P2.4) — Multimodal OCR & P&ID Inspection Studio (`v1.5.0`)
**Branch:** `feature/p2-4-ocr-pid-studio`  
**Goal:** End-to-end scanned PDF, handwritten note, and P&ID extraction inside the UI.

### Steps
1. **Backend (`backend/ocr/`):**
   - Add local PDF page rendering (`pdftoppm`/`pypdf`) + overlapping tile splitting (`plan_pid_tiles`).
   - Run `glm-ocr:q8_0` (`Text Recognition:`, `Table Recognition:`, `Formula Recognition:`) per page/tile.
   - Escalate low-confidence tiles (`< 0.80`) automatically to `qwen3.5:9b` (or Mac `gemma4:26b`).
   - Run `deduplicate_tags` to extract clean equipment tags (`PSV-*`, `HEX-*`, `P-*`, `V-*`, `SD-*`).
2. **Frontend (`frontend/src/pages/OcrPage.tsx`):**
   - Add **OCR Studio** view in sidebar / `⌘K`.
   - Upload PDF/PNG/JPG/HEIC → preview page/tiles → view extracted Markdown tables, LaTeX, and tag pills → one-click **"Index into Knowledge Base"** or **"Draft Approval Note"**.
3. **Tests:**
   - Multi-page scanned sample PDF extracts tables + tags offline with `external_calls == 0`.

### Exit Gate
- [ ] OCR unit tests green (`test_ocr_rag.py` + PDF tests)
- [ ] Live scanned document extraction verified via BrowserOS Neo MCP
- [ ] Bump `VERSION` to `1.5.0`, update `CHANGELOG.md`, merge to `main`, tag `v1.5.0`

---

## Stage 5 (P2.5) — Full Deliverables Suite: `.xlsx` & `.pptx` + QA (`v1.6.0`)
**Branch:** `feature/p2-5-deliverables-suite`  
**Goal:** Generate all 3 industrial deliverable formats (`.docx`, `.xlsx`, `.pptx`) with automated QA verification.

### Steps
1. **Backend (`backend/deliverables/`):**
   - Expose `create_workbook` (live Excel formulas) + `verify_workbook` (error token scan: `#REF!`, `#DIV/0!`, `#VALUE!`, `#NAME?`, `#N/A`, `#NUM!`).
   - Add `create_board_deck` (`.pptx` with Title, Summary, KPI grid, Findings, Recommendation slides).
   - Optional offline LibreOffice headless render for preview thumbnails.
2. **Frontend (`frontend/src/pages/SandboxPage.tsx`):**
   - Add tabs: **Approval Note (`.docx`)**, **Workbook (`.xlsx`)**, **Board Deck (`.pptx`)** with QA pass/fail badge, SHA-256 seal, and direct **Download** button.
3. **Tests:**
   - Verify generated `.docx`, `.xlsx`, and `.pptx` are valid ZIP/OOXML archives with zero formula errors and valid SHA-256.

### Exit Gate
- [ ] All 3 formats generate, verify, and download from UI cleanly
- [ ] Bump `VERSION` to `1.6.0`, update `CHANGELOG.md`, merge to `main`, tag `v1.6.0`

---

## Stage 6 (P2.6) — Enterprise Security, Auth & Hardened Sandbox (`v1.7.0`)
**Branch:** `feature/p2-6-security-hardening`  
**Goal:** Production security posture for confidential PSU / refinery deployments.

### Steps
1. **Auth & RBAC (`lc-server`, `lc-policy`):**
   - Add local hashed password login (`argon2`/`bcrypt`), refresh/revoke tokens, and keep quick role switcher behind `--dev-auth`.
   - Add optional LDAP / AD / OIDC on-prem adapter interface.
2. **Sandbox Hardening (`backend/sandbox/`):**
   - Enable real Docker `--network none --read-only --cap-drop ALL --pids-limit 128` execution mode with UI badge (`Docker Isolated` vs `Subprocess Restricted`).
   - Optional `runsc` (gVisor) runtime flag in `deploy/compose/compose.linux-cuda.yml`.
3. **Compliance & Hook Trust:**
   - Add exportable **Sovereignty Compliance Report** on `AuditPage.tsx` proving `external_calls == 0`.
   - Enforce `.agents/hook-trust.sha256` verification in CI/scripts.
4. **Tests:**
   - Security regression suite: path traversal, XSS, RBAC escalation, blocked outbound socket in sandbox, tampered audit detection.

### Exit Gate
- [ ] All security regression tests pass
- [ ] Compliance report exports cleanly from UI
- [ ] Bump `VERSION` to `1.7.0`, update `CHANGELOG.md`, merge to `main`, tag `v1.7.0`

---

## Stage 7 (P2.7) — Packaging, Scale-Up & E2E Suite (`v2.0.0`)
**Branch:** `feature/p2-7-packaging-e2e`  
**Goal:** One-command offline startup on Mac & Windows + automated E2E regression tests.

### Steps
1. **One-Command Launchers:**
   - `scripts/start_local.sh` (macOS/Linux: verifies Ollama, builds/starts `lc-server` with ephemeral JWT secret, serves `frontend/dist`).
   - `scripts/start_local.ps1` (Windows RTX 4060 8 GB with `HARDWARE_PROFILE=cuda-8gb`).
2. **Scale-Up & Backup:**
   - Optional Redis queue + multi-replica vLLM V1 APC sticky load-balancer profile (`cuda-48gb` / `cuda-80gb`).
   - Backup/restore verification script (`deploy/scripts/backup_local.sh` + restore check).
3. **E2E & Benchmarks (`testing/`):**
   - Playwright E2E suite covering Login, Streaming Chat, Image/HEIC Vision, RAG Upload & Search, OCR, Sandbox, `.docx`/`.xlsx`/`.pptx` Download, Audit Verification, and `external_calls == 0`.
   - Benchmark script measuring TTFT, tok/s, VRAM swap time, and RAG recall@5.

### Exit Gate
- [ ] Full Wi-Fi OFF demo passes end-to-end
- [ ] Rust + Python + Playwright suites all green
- [ ] Bump `VERSION` to `2.0.0`, update `CHANGELOG.md`, merge to `main`, annotated tag `v2.0.0`
