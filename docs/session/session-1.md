# Session 1 — Complete Context & Engineering Log

> **Session Date:** 2026-12-25 (17:12 – 20:13 IST)  
> **Project:** Sovereign On-Premise Agentic AI Workbench (`LocalCodex`) — **MRPL Problem Statement 26117**  
> **Repository:** `https://github.com/asmohamedarfeen/Harness-for-local-agents-.git`  
> **Active Branch at Close:** `main` @ `4c636a5` (`origin/main` @ `3cb0360`)  
> **Hardware:** Apple Silicon MacBook M4 Pro (24 GB Unified Memory — `metal-24gb`)  
> **Parity Target:** Windows NVIDIA RTX 4060 (8 GB VRAM — `cuda-8gb`)  
> **Status:** All servers stopped (`ALL_PORTS_FREE`), Phase 2 plan drafted.

---

## 1. Session Summary (TL;DR)

In Session 1, we moved LocalCodex from a dry-run Phase 1 scaffold (`v1.0.0`, `b81e8a9`) to a **fully live, end-to-end tested, minimalist React + Rust + Ollama + Python Worker workbench**:
1. Evaluated model providers (`llama.cpp`/Ollama vs MLX/vLLM/SGLang/LM Studio).
2. Replaced all old Ollama models on disk with the new cross-platform parity stack (`qwen3.5:9b`, `qwen3.5:4b`, `glm-ocr:q8_0`, `nomic-embed-text`) + Mac optional `gemma4:26b`.
3. Rewrote `config/profiles/metal-24gb.yaml`, added `config/profiles/cuda-8gb.yaml`, added `OCR` and `HEAVY` roles, and wired live `OllamaAdapter` (`v1.0.1`).
4. Ran the full app locally, diagnosed & fixed **loopback CORS preflight** on `lc-server`.
5. Completely rewrote `frontend/` in **React + TypeScript + Vite + Tailwind CSS v4** using a **Warm Editorial Monochrome** design system (`minimalist-ui` + `emil-design-eng` skills) with custom geometric SVG icons, collapsible sidebar, and instant `⌘K` command palette.
6. Wired **live loopback Ollama generation** into `lc-server` (`POST /api/tasks`), decoded `\uXXXX` JSON escapes, raised `num_predict` to `8192`, and added automatic HTML artifact saving to `artifacts/<task_id>/index.html`.
7. Built and verified Mohamed Arfeen's complete **resume portfolio website** end-to-end through the React UI via **BrowserOS Neo MCP**.
8. Added **live model working status**, 4-step progress strip, elapsed timer, and an **XSS-safe Markdown preview renderer** with `Preview / Raw` toggle and one-click Copy.
9. Added **end-to-end Vision image support**: paste (`Cmd+V`), drag-and-drop, file picker, thumbnail previews, `12 MiB` body limit, and **automatic offline HEIC/HEIF → PNG conversion** (`sips` / `magick` / `heif-convert`).
10. Audited the entire UI against **MRPL PS 26117**, built **`KnowledgePage.tsx` (Local RAG)** and **`SandboxPage.tsx` (Isolated Python + `.docx` Deliverables)**, fixed 3 real backend↔frontend contract bugs, verified everything live in BrowserOS Neo MCP, merged & pushed to `origin/main`.
11. Stopped all running ports (`3000`, `3001`, `8080`), rewrote `docs/RUN_LOCAL.md`, and drafted the Phase 2 end-to-end plan (`docs/plans/2026-12-25-phase-2-plan.md`).

---

## 2. Model Stack & Disk Changes

### Why Ollama / `llama.cpp`?
- Confirmed the harness abstracts inference behind `ModelAdapter` (`backend/models/adapters/base.py`) and `ModelRouter` (`backend/models/router.py`).
- Can swap to `MLX` (`mlx-lm`), `vLLM V1`, `SGLang`, or any OpenAI-compatible loopback server later by adding/configuring an adapter.

### Unwanted Models Deleted (~42 GB freed)
- `qwen2.5vl:7b` (6.0 GB)
- `qwen3:4b` (2.5 GB)
- `gemma3:12b` (8.1 GB)
- `qwen2.5-coder:14b` (9.0 GB)
- `devstral:24b` (14 GB)
- `qwen3:8b` (5.2 GB)

### Installed & Verified Local Models (Disk free: 26 GB → 40 GB)
| Model | Size | Role(s) | Notes |
| :--- | :--- | :--- | :--- |
| `qwen3.5:9b` | 7.6 GB | `planner`, `coder`, `vision` | Unified vision + tools + hybrid thinking; runs 100% GPU MLX |
| `qwen3.5:4b` | 4.0 GB | `fast` (router / summary) | Uses `think: false` for fast routing |
| `glm-ocr:q8_0` | 1.8 GB | `ocr` | Specialized 0.9B structure-first OCR (tables, formulas, LaTeX/Markdown) |
| `nomic-embed-text:latest` | 274 MB | `embedder` | Kept; 768-dim local embeddings |
| `gemma4:26b` | 16.0 GB | `heavy` (Mac optional) | MoE (~25.2B total / ~3.8B active), native vision + tools |

*(On Windows RTX 4060 8 GB, `cuda-8gb.yaml` caps `num_ctx` at 8K–12K and sets `single_active_heavy` across heavy models.)*

---

## 3. Complete Git Commit Ledger (Session 1)

Base before session: `b81e8a9` (`merge: release LocalCodex MVP v1.0.0 (Stages 0-6 complete)`).

| Hash | Branch / Status | Summary |
| :--- | :--- | :--- |
| `221ae4c` | Pushed to `main` | `feat(models): update metal/cuda-8gb profiles and wire live Ollama adapter` (`v1.0.1`) |
| `25e5f85` | Pushed to `main` | `docs: add local run guide for Ollama models and backend` |
| `e258aee` | Pushed to `main` | `fix(server): handle loopback CORS preflight for local web UI login` |
| `8c2c5bd` | Pushed to `main` | `feat(ui): rewrite frontend with minimalist React + TypeScript + Tailwind` |
| `20a5be9` | Pushed to `main` | `feat(server,ui): wire live loopback Ollama replies into lc-server and Workbench` |
| `67ae547` | Pushed to `main` | `feat(server): decode \uXXXX JSON escapes, raise token cap to 8192, and auto-save HTML artifacts` |
| `939aade` | Pushed to `main` | `feat(ui): add live model status, step progress, and elapsed timer` |
| `f4d6bed` | Pushed to `main` | `feat(ui): render formatted Markdown responses with Preview/Raw toggle and copy` |
| `df31f01` | Pushed to `main` | `feat(vision): add paste, drag-and-drop, and upload image support end-to-end` |
| `6079c73` | Pushed to `main` | `feat(vision): add automatic offline HEIC/HEIF to PNG conversion` |
| `3cb0360` | Pushed to `main` (`origin/main`) | `feat(ui): add Knowledge/RAG, Sandbox, and Deliverables spaces; fix worker/audit contracts` |
| `4c636a5` | Local `main` *(unpushed)* | `docs: rewrite RUN_LOCAL.md for React UI, lc-server, vision, and RAG` |

*(Uncommitted user file left untouched: `docs/plans/test.py`.)*

---

## 4. Major Bugs Found & Fixed (Key Lessons)

1. **`OllamaAdapter` dry-run bug (`backend/models/adapters/ollama.py`):** Referenced `request.effort.value`, which did not exist on `AdapterRequest`. Fixed to read `request.metadata.get("effort", "medium")`.
2. **Loopback CORS blocking login (`rust_daemon/crates/lc-server/src/routes.rs`):** Browser UI on `127.0.0.1:3000` calling `127.0.0.1:8080/api/auth/login` failed with `Failed to fetch` because `OPTIONS` preflight returned `404` without CORS headers. Added `204 No Content` preflight and **loopback-only** `Access-Control-Allow-Origin` (`127.0.0.1`, `localhost`, `[::1]`; external origins blocked).
3. **`lc-server` missing live LLM call (`routes.rs`):** `POST /api/tasks` only emitted `model_selected` + `egress_snapshot`. Added pure-stdlib loopback `call_local_ollama()` (gated by `LC_DRY_RUN=0`, increments `allowed_local_calls`, emits `assistant_response`, returns `"response"`).
4. **Go-escaped `\uXXXX` JSON in Ollama replies (`auth.rs`):** Ollama encodes `<`, `>`, `&` as `\u003c`, `\u003e`, `\u0026`. Added full `\uXXXX` decoding to `extract_json_string`.
5. **HTML generation truncation (`routes.rs`):** `num_predict: 4096` cut off the resume website inside the Skills section. Raised to `num_predict: 8192` and `read_timeout: 300s`, producing a complete `14.4 KB` document ending with `</body></html>`.
6. **HEIC/HEIF screenshots rejected by Ollama (`auth.rs`, `routes.rs`, `WorkbenchPage.tsx`):** Ollama returned `"qwen3.5 does not support  input"` on raw HEIC bytes. Added standard Base64 encode/decode + ISO BMFF `ftyp` detection + automatic offline conversion via macOS `/usr/bin/sips` (fallback: `magick` / `heif-convert`).
7. **Worker RPC contract mismatch (`api.ts`, `WorkbenchPage.tsx`):** Old UI sent `params` instead of `args` and called non-existent actions (`validate_upload`, `scan_ast`, `check_qa`). Fixed to match `backend/worker_runner.py` (`{ worker, action, args }`).
8. **RAG `hybrid_search` response keys (`KnowledgePage.tsx`):** `backend/rag/service.py` returns `hits` with `content` (not `results` / `text`). Fixed so ranked hits + equipment tags (`HEX-04`, `PSV-401`, `SD-04`) display cleanly.
9. **`.docx` `findings` schema (`SandboxPage.tsx`):** `build_docx_approval_note` expects `[{ title, detail }]` dicts, not plain strings (`AttributeError: 'str' object has no attribute 'get'`). Fixed.
10. **Audit Ledger field mapping (`AuditPage.tsx`):** `lc-server` nests `actor`/`role`/`status`/`policy_rule` inside a JSON `payload` string and names the hash `event_hash` (not `hash`). Fixed so all columns render real data.

---

## 5. End-to-End Verification Results (BrowserOS Neo MCP & CLI)

| Test | Result | Evidence |
| :--- | :--- | :--- |
| Live Python backend smoke (`LC_DRY_RUN=0`) | PASS | `llm_healthy: true`, `qwen3.5:4b` → `'OK'` (`3782ms`), `nomic-embed-text` → `768` dim |
| Unit tests (Python) | PASS | `testing/backend/unit` — all green (incl. `test_model_router.py` 5/5) |
| Unit tests (Rust `lc-server`) | PASS | `cargo test -p lc-server` — **3/3 passed** |
| React production build | PASS | `tsc -b && vite build` — **0 errors** (~355ms) |
| UI Login (`127.0.0.1:3000` → `8080`) | PASS | `operator` / `admin` JWT issued, zero console errors |
| Live `"hi"` through UI | PASS | `qwen3.5:9b` → `"Hello! How can I help you today?"` (`tokens_out: 9`, `external_calls: 0`) |
| Resume website task via UI | PASS | Complete `14.4 KB` HTML saved to `artifacts/task-1/index.html` & `artifacts/mohamed-arfeen-resume-website/index.html` |
| PNG Vision test via UI | PASS | `test_red_square.png` → routed `vision` (`qwen3.5:9b`) → `"red"` (`1.0s`) |
| HEIC Screenshot Vision test (live) | PASS | `Screenshot 2026-12-25 at 7.55.16 PM.heic` → auto-PNG → `"LocalCodex — Sovereign Agent"` |
| RAG Upload + Hybrid Search via UI | PASS | `sample_sop.md` → 1 chunk, query `"PSV-401 relief valve"` → hit `SCORE 0.016`, tags `HEX-04`, `PSV-401`, `SD-04` |
| Isolated Python Sandbox via UI | PASS | `Design pressure: 19.58 bar` (`14.06ms`, `exit_code: 0`, `violations: []`) |
| Sealed `.docx` Deliverable via UI | PASS | `artifacts/approval-note-1798209512933.docx` (`qa_verified: true`, SHA-256 `ab117ed9a30f1d13...`) |
| Audit Ledger via UI | PASS | 9 events, `VERIFIED`, real `operator`/`ADMIN`/`OK`/hash values |
| Ports Stopped at End | PASS | `lsof -i :3000 -i :8080` + `:3001` → `ALL_PORTS_FREE` |

---

## 6. Key Artifacts & Docs Produced

- [`docs/RUN_LOCAL.md`](../RUN_LOCAL.md) — Exact rewritten guide to start the entire local stack.
- [`docs/plans/2026-12-25-phase-2-plan.md`](../plans/2026-12-25-phase-2-plan.md) — End-to-end Phase 2 roadmap (`P2.1` → `P2.7`, `v2.0.0`).
- `artifacts/mohamed-arfeen-resume-website/index.html` — Resume website generated end-to-end by LocalCodex (gitignored).
- `artifacts/approval-note-1798209512933.docx` — SHA-256 sealed inspection approval note generated via UI (gitignored).

---

## 7. Quick Resume Checklist for Session 2

1. Start local stack following [`docs/RUN_LOCAL.md`](../RUN_LOCAL.md).
2. Decide whether to push `4c636a5` (and this session log + Phase 2 plan) to `origin/main`.
3. Review the 4 open decisions at the bottom of [`docs/plans/2026-12-25-phase-2-plan.md`](../plans/2026-12-25-phase-2-plan.md).
4. Start **P2.1** (`feature/p2-1-streaming-artifacts`): real SSE token streaming, multi-turn chat, and `/api/artifacts/{id}` download endpoint.
