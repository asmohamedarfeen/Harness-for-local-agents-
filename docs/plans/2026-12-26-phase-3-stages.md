# Phase 3 — Stage-by-Stage Execution Plan (`v2.4.0` → `v3.0.0`)

> **Date:** 2026-12-26  
> **Companion Doc:** [`2026-12-26-phase-3-plan.md`](2026-12-26-phase-3-plan.md)  
> **Baseline:** `main` @ `c922f55` (`v2.4.0`)  
> **Governance:** One branch per stage, Conventional Commits, no `--no-verify`, verify gates before merging to `main`.

---

## Stage Overview & Execution Order

```mermaid
flowchart LR
    PRE["Pre-Flight\ncheckpoint/pre-p3-v2.4.0"] --> S1["Stage 1 (P3.1 · v2.5.0)\nAuth + Persistent Audit"]
    S1 --> S2["Stage 2 (P3.2 · v2.6.0)\nDocker Sandbox + .shadow_git"]
    S1 --> S3["Stage 3 (P3.3 · v2.7.0)\nMulti-Page PDF + P&ID OCR"]
    S1 --> S4["Stage 4 (P3.4 · v2.8.0)\nLibreOffice QA + Templates"]
    S2 --> S5["Stage 5 (P3.5 · v3.0.0)\nDB, Dockerfiles, E2E & Docs"]
    S3 --> S5
    S4 --> S5
```

*(Stages 2, 3, and 4 touch disjoint backend/frontend modules and can run **in parallel** once Stage 1's auth/audit contracts are merged into `main`.)*

---

## Pre-Flight (Before Stage 1)

1. Confirm working tree is clean (`docs/plans/test.py` stays untouched and untracked).
2. Confirm all 5 Open Decisions in `2026-12-26-phase-3-plan.md` are locked.
3. Create immutable rollback tag:
   ```bash
   git tag -a checkpoint/pre-p3-v2.4.0 -m "checkpoint: clean baseline before Phase 3"
   ```
4. Verify baseline hooks and checks:
   ```bash
   python3 scripts/verify_no_secrets.py && python3 scripts/verify_no_egress.py && ./scripts/verify_hook_trust.sh
   ```

---

## Stage 1 (`P3.1` · `v2.5.0`) — Hardened Auth & Persistent Audit Chain

- **Branch:** `feature/p3-1-auth-audit-persistence`
- **Commit / Tag:** `feat(p3-1): add salted local auth, revocable JWTs, and persistent audit JSONL` → `v2.5.0`
- **Rollback:** `git checkout checkpoint/pre-p3-v2.4.0`

### Subagent Slices
| Slice | Effort | Mode | Owned Files |
| :--- | :--- | :--- | :--- |
| 1A — Persistent Audit JSONL | `medium` | Parallel | `rust_daemon/crates/lc-audit/src/lib.rs`, `rust_daemon/crates/lc-server/src/lib.rs` *(audit hooks)* |
| 1B — Local User Store & Revocable JWT | `medium` | Parallel | `rust_daemon/crates/lc-server/src/auth.rs`, `rust_daemon/crates/lc-server/src/routes.rs` |
| 1C — Login & Audit UI | `low` | After 1A+1B | `frontend/src/pages/LoginPage.tsx`, `frontend/src/pages/AuditPage.tsx`, `frontend/src/layouts/AppLayout.tsx`, `frontend/src/services/api.ts`, `frontend/src/types/api.ts` |

### Execution Steps
1. **Audit JSONL (`lc-audit`):**
   - Add `AuditChain::load_or_create(path)` and `append_persisted(...)` writing one JSON line per event (`seq`, `ts`, `prev_hash`, `event_hash`, `event_type`, `payload`) with `flush` + `sync_all`.
   - On startup, replay `data/audit/audit.jsonl` and run `verify_all()`. If corrupted/tampered, fail closed with an explicit error log naming the broken sequence number.
2. **Auth Hardening (`auth.rs`, `routes.rs`):**
   - Implement pure-Rust `pbkdf2_hmac_sha256(password, salt, iterations)` (100,000 iterations, random 16-byte salt from OS RNG).
   - Add `UserStore` persisted atomically to `data/auth/users.json` (`.tmp` → `rename`).
   - Seed initial admin from `LC_ADMIN_USER` / `LC_ADMIN_PASSWORD` when store is empty (fail closed if `LC_DEV_AUTH=0` and no users exist).
   - Add `jti` claim to JWT + persisted revocation list (`data/auth/revoked_jtis.json`).
   - Gate passwordless role-selectable login behind `LC_DEV_AUTH=1` (default `0`).
   - Expose:
     - `POST /api/auth/login` (real credential check; ignores caller-supplied `role` when `LC_DEV_AUTH=0`)
     - `POST /api/auth/logout` (revokes current `jti`)
     - `GET /api/auth/me` (returns current user + role)
     - `POST /api/auth/users` (`admin` only)
   - Include `"dev_auth": bool` and `"audit_persisted": true` in `GET /api/health`.
3. **Frontend (`LoginPage.tsx`, `AppLayout.tsx`, `AuditPage.tsx`):**
   - Add password field to `LoginPage.tsx`; show quick role pills only when `health.dev_auth === true`.
   - Wire Sign Out to call `POST /api/auth/logout` before clearing `localStorage`.
   - Display persisted chain status badge in `AuditPage.tsx`.
4. **Tests:**
   - Rust unit tests: PBKDF2 verify/reject, wrong password `401`, caller role override blocked, JWT `jti` revocation `401`, audit JSONL restart survival, 1-byte tamper detected.

### Verification Commands
```bash
cd rust_daemon && cargo test --offline && cd ..
cd frontend && npm run build && cd ..
```

### Exit Gate
- Unauthenticated or wrong-password login returns `401`.
- Restarting `lc-server` keeps all prior audit events with `valid: true`.
- Tampering 1 byte in `data/audit/audit.jsonl` fails startup verification.

---

## Stage 2 (`P3.2` · `v2.6.0`) — Real Docker `--network none` Sandbox & `.shadow_git/` Rollback

- **Branch:** `feature/p3-2-docker-sandbox-shadow-git`
- **Commit / Tag:** `feat(p3-2): execute sandbox in Docker --network none and wire shadow_git rollback` → `v2.6.0`
- **Rollback:** `git checkout v2.5.0`

### Subagent Slices
| Slice | Effort | Mode | Owned Files |
| :--- | :--- | :--- | :--- |
| 2A — Docker Runner & AST Hardening | `medium` | Parallel | `backend/sandbox/service.py`, `backend/sandbox/schemas.py`, `testing/backend/unit/test_sandbox_deliverables.py` |
| 2B — Sandbox IDE Status UI | `low` | After 2A | `frontend/src/pages/SandboxPage.tsx`, `frontend/src/types/api.ts` |

### Execution Steps
1. **Docker Execution (`backend/sandbox/service.py`):**
   - Add cached `detect_docker_runtime()` checking `docker info` (and optional `LC_DOCKER_RUNTIME=runsc` for gVisor).
   - Implement `SandboxService.execute_isolated` to mount script read-only into `build_docker_sandbox_cmd(...)` (`--network none`, `--cap-drop ALL`, `--read-only`, `--security-opt no-new-privileges`, `--tmpfs /tmp:rw,noexec,nosuid,size=64m`, `--memory`, `--cpus`, `--pids-limit`).
   - Return explicit `isolation_mode`: `"docker_isolated"` | `"subprocess_restricted"`. Only allow subprocess fallback when `LC_ALLOW_SUBPROCESS_SANDBOX=1` (otherwise return clear `rejected: true` error).
   - Add AST blocks for `eval`, `exec`, `compile`, `getattr`, `globals`, `locals`, `vars`, `__builtins__`.
2. **`.shadow_git/` Rollback (`backend/sandbox/service.py`):**
   - Implement `create_checkpoint(task_id, workspace_path, label)` using `GIT_DIR=<workspace>/.shadow_git` and `GIT_WORK_TREE=<workspace>` (zero touch to user `.git`).
   - Implement `rollback_checkpoint(task_id, checkpoint_id)` restoring exact tracked snapshot and returning updated file list.
3. **UI (`SandboxPage.tsx`):**
   - Replace hardcoded status bar isolation label with real `isolation_mode` returned by backend (`Docker · --network none` vs amber `Subprocess Restricted`).
   - Display Docker command preview toggle for transparency.
4. **Tests:**
   - Unit tests for Docker command args, gVisor flag, blocked dynamic AST bypasses (`eval`/`getattr`), strict fail-closed when Docker absent & fallback disabled, and `.shadow_git/` create/rollback round-trip.

### Verification Commands
```bash
python3 -m unittest testing/backend/unit/test_sandbox_deliverables.py -v
cd frontend && npm run build && cd ..
```

### Exit Gate
- `import socket` fails inside Docker `--network none` and is rejected in subprocess mode.
- `.shadow_git/` checkpoint + rollback restores exact modified/deleted file contents.

---

## Stage 3 (`P3.3` · `v2.7.0`) — Multi-Page PDF & Tiled P&ID OCR Pipeline

- **Branch:** `feature/p3-3-multipage-ocr-pid`
- **Commit / Tag:** `feat(p3-3): add streaming PDF OCR, real P&ID tile cropping, and VLM escalation` → `v2.7.0`
- **Rollback:** `git checkout v2.6.0`

### Subagent Slices
| Slice | Effort | Mode | Owned Files |
| :--- | :--- | :--- | :--- |
| 3A — Streaming PDF + Tiler + Escalation | `medium` | Parallel | `backend/ocr/service.py`, `backend/ocr/tiler.py`, `testing/backend/unit/test_ocr_rag.py` |
| 3B — OCR Studio Multi-Page UI | `medium` | After 3A | `frontend/src/pages/OcrPage.tsx`, `frontend/src/services/api.ts` |

### Execution Steps
1. **Cross-Platform HEIC Helper (`backend/ocr/service.py`):**
   - Support macOS `/usr/bin/sips` with fallback to `magick` and `heif-convert` (matching `lc-server`).
2. **Real P&ID Tile Cropping (`backend/ocr/tiler.py`, `service.py`):**
   - Implement `OcrService.build_pid_tiles` using `Pillow` (with clear error if not installed) to crop real overlapping PNG tiles using `compute_overlapping_tiles`, enforcing `max_tiles` guard (default `24`).
   - Run `glm-ocr:q8_0` per tile and merge via `deduplicate_tags`.
3. **Streaming Multi-Page PDF (`backend/ocr/service.py`):**
   - Implement `OcrService.inspect_document` to render 1 page at a time @ 200–250 DPI (`pypdfium2` or `pdftoppm`), extract text/tables/formulas, delete temp PNG immediately after each page, and return per-page provenance (`page_num`, `engine`, `text`, `tags`).
4. **Automatic VLM Escalation:**
   - If a page/tile returns empty text, excessive garbled chars, or `confidence < threshold`, automatically retry with `qwen3.5:9b` (local loopback) and mark `engine: "vlm-escalated"`.
5. **UI (`OcrPage.tsx`):**
   - Accept PDF files alongside PNG/JPG/WebP/HEIC.
   - Show page-by-page results, engine badge (`digital` / `glm-ocr` / `vlm-escalated`), deduplicated tag chips with tile coordinates, and **"Index All Pages into Knowledge Base"** button.

### Verification Commands
```bash
python3 -m unittest testing/backend/unit/test_ocr_rag.py -v
cd frontend && npm run build && cd ..
```

### Exit Gate
- Multi-page PDF processes 1 page at a time with temp files cleaned up.
- Overlapping P&ID tile boundary tags deduplicate cleanly with `external_calls == 0`.

---

## Stage 4 (`P3.4` · `v2.8.0`) — LibreOffice Formula Recalc, Visual QA & Corporate Templates

- **Branch:** `feature/p3-4-libreoffice-qa-templates`
- **Commit / Tag:** `feat(p3-4): add LibreOffice QA verification and corporate templates` → `v2.8.0`
- **Rollback:** `git checkout v2.7.0`

### Subagent Slices
| Slice | Effort | Mode | Owned Files |
| :--- | :--- | :--- | :--- |
| 4A — LibreOffice QA + Templates | `medium` | Parallel | `backend/deliverables/service.py`, `backend/deliverables/pptx_builder.py`, `config/templates/` |
| 4B — QA Badge & Preview UI | `low` | After 4A | `frontend/src/pages/SandboxPage.tsx` |

### Execution Steps
1. **Corporate Templates (`config/templates/`):**
   - Add `approval_note.json`, `engineering_sheet.json`, and `board_deck.json` defining neutral MRPL-style classification footers (`CONFIDENTIAL — ON-PREMISE ONLY`), header banners, and sign-off blocks.
2. **LibreOffice Headless QA (`backend/deliverables/service.py`):**
   - Implement `verify_with_libreoffice(artifact_path, run_vlm_visual_qa=False)`:
     - Use isolated temp profile (`-env:UserInstallation=file://<tmpdir>/lo_profile`), scrubbed offline env, and `timeout_s=60`.
     - `.xlsx`: convert to recalculated `.xlsx` and scan evaluated cell values for `#REF!`, `#DIV/0!`, `#VALUE!`, `#NAME?`, `#N/A`, `#NUM!`.
     - `.docx` / `.pptx`: convert to PDF + optional PNG page preview thumbnails (`pdftoppm`).
     - When `soffice` is unavailable, return `qa_mode: "structural_only"` honestly instead of failing or faking pass.
3. **UI (`SandboxPage.tsx`):**
   - Render `LibreOffice Verified` vs `XML Structure Only` badge and preview thumbnails when returned.

### Verification Commands
```bash
python3 -m unittest testing/backend/unit/test_sandbox_deliverables.py -v
cd frontend && npm run build && cd ..
```

### Exit Gate
- All 3 deliverable formats embed classification headers/footers and valid SHA-256 seals.
- Formula errors are caught and reported honestly by `verify_with_libreoffice` / XML checker.

---

## Stage 5 (`P3.5` · `v3.0.0`) — DB Adapter, Turnkey Packaging, E2E Suite & Docs Sync

- **Branch:** `feature/p3-5-packaging-e2e-docs`
- **Commit / Tag:** `feat(p3-5): add pgvector adapter, Dockerfiles, Playwright E2E, and v3.0.0 docs` → `v3.0.0`
- **Rollback:** `git checkout v2.8.0`

### Subagent Slices
| Slice | Effort | Mode | Owned Files |
| :--- | :--- | :--- | :--- |
| 5A — Launchers & Dockerfiles | `low` | Parallel | `scripts/start_local.sh`, `scripts/start_local.ps1`, `.agents/hook-trust.sha256`, `deploy/docker/`, `deploy/compose/compose.yml` |
| 5B — Docs & CUDA Matrix | `low` | Parallel | `README.md`, `docs/RUN_LOCAL.md`, `docs/CUDA_VERIFICATION.md`, `CHANGELOG.md`, `VERSION` |
| 5C — Optional `pgvector` Adapter | `medium` | Parallel | `backend/rag/store.py`, `backend/rag/service.py` |
| 5D — Playwright E2E & API Tests | `medium` | After 5A | `testing/frontend/e2e/`, `testing/backend/api/` |

### Execution Steps
1. **Fix Launchers (`scripts/`):**
   - Print dynamic `$(cat VERSION)` instead of hardcoded `v2.0.0`.
   - Rebuild `frontend/dist` automatically when `frontend/src` or `package.json` is newer than `frontend/dist/index.html` (or `--rebuild` flag).
   - Pass `LC_DEV_AUTH=1` only when explicitly requested (`--dev-auth`).
   - Re-sign `.agents/hook-trust.sha256`.
2. **Air-Gapped Compose (`deploy/`):**
   - Add `lc-server.Dockerfile`, `frontend.Dockerfile` (loopback Nginx), and `sandbox.Dockerfile` (`python3 -I`, non-root).
   - Wire `frontend` service into `deploy/compose/compose.yml`.
3. **Optional `pgvector` Backend (`backend/rag/store.py`):**
   - Keep SQLite (`data/rag/localcodex.db`) as zero-Docker default; activate PostgreSQL/`pgvector` when `DATABASE_URL` starts with `postgresql://`.
4. **Automated Tests (`testing/`):**
   - Write backend API tests covering auth (`401`/`403`), logout revocation, audit persistence, OCR, sandbox, and deliverables download headers.
   - Write Playwright E2E tests covering full happy paths + asserting **zero non-loopback network requests**.
5. **Docs & Release (`README.md`, `CHANGELOG.md`, `VERSION`):**
   - Rewrite `README.md` completely for `v3.0.0` (React/Vite/Tailwind on `:3000`, `lc-server` on `:8080`, live Ollama, Memory Drawer, Vision/HEIC, auth env vars, Docker sandbox).
   - Add `docs/CUDA_VERIFICATION.md` with benchmark template (`TTFT`, `tok/s`, swap latency, `recall@5`).
   - Bump `VERSION` → `3.0.0`, update `CHANGELOG.md` and `docs/VERSION_LEDGER.md`, tag `v3.0.0`.

### Final Release Verification Commands (Wi-Fi OFF)
```bash
cd rust_daemon && cargo test --offline && cd ..
python3 -m unittest discover -s testing/backend/unit -v
python3 -m unittest discover -s testing/backend/api -v
python3 -m unittest discover -s testing/backend/integration -v
python3 -m unittest discover -s testing/contracts -v
python3 -m unittest discover -s testing/frontend/unit -v
python3 scripts/verify_no_secrets.py
python3 scripts/verify_no_egress.py
./scripts/verify_hook_trust.sh
cd frontend && npm run build && cd ..
```

### Release Exit Gate
- Every unit, API, integration, contract, security, and Playwright E2E test passes offline.
- `git status` is clean, all hooks passed without `--no-verify`, and `v3.0.0` is tagged cleanly.
