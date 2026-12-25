# LocalCodex Build Stages & Execution Roadmap (`stages.md`)

> **Project:** Sovereign On-Premise Agentic AI Workbench (`LocalCodex`) — **MRPL Problem Statement 26117**  
> **Architecture:** Hybrid Polyglot (**Structure 2+**) — Rust Control Plane (`rust_daemon/`) + Isolated Python Specialist Workers (`backend/`) + Shared Schemas (`contracts/`) + Offline React Web UI (`frontend/`)  
> **Core Rule:** Never start **Stage N+1** until **Stage N** passes its offline verification gate.  
> **Companion Docs:** [PRD.md](../PRD.md) · [ARCHITECTURE.md](../ARCHITECTURE.md) · [docs/STRUCTURE.md](./STRUCTURE.md) · [docs/architecture/rust_new.md](./architecture/rust_new.md) · [AGENTS.md](../AGENTS.md)  
> **Status:** Active Plan · **Current Repo Version:** `v0.1.0`

---

## 1. Locked Strategic Decisions

1. **Do NOT clone OpenAI Codex's repo or full structure.**  
   Codex is a terminal coding CLI built for cloud frontier models (`/v1/responses`, `/responses/compact`, `apply_patch`). Our product is an **air-gapped industrial multimodal workbench** (OCR, P&ID tiling, local SOP RAG, sandboxed engineering math, `.docx`/`.xlsx` QA, RBAC, Web UI, live zero-egress proof).
2. **Steal only Codex's proven engineering patterns:**  
   Client–server daemon (`stream-json` events), deny-first policy gate, strict sandboxing (`--network none`), `.shadow_git/` checkpoints/undo, append-only JSONL rollouts, and `.hook-trust` SHA-256 verification.
3. **Separate "Model Router" from "Model Optimizer / Load Balancer":**
   - **Basic Model Router (Stage 2 — Early, Mandatory):** Picks the right model role (`planner`, `coder`, `vision`, `fast`, `embedder`) and enforces the **24 GB swap lock**.
   - **Optimizer / Load Balancer (Stage 6 — Late, Scale-Up):** Multi-GPU / multi-replica vLLM pool routing, sticky APC prefix-cache routing, request queues, and failover.
4. **Build CLI *before* Web UI:**  
   A thin CLI (`lc-cli`) speaking the exact same daemon `stream-json` contract lets us test every loop, permission gate, model swap, OCR pipeline, and deliverable generator in seconds before wiring React components.

---

## 2. End-to-End Build Order Diagram

```mermaid
flowchart LR
    S0["Stage 0: Lock Structure & Contracts"] --> S1["Stage 1: Rust Core & Security (R1)"]
    S1 --> S2["Stage 2: Daemon & Basic Model Router (R2)"]
    S2 --> S3["Stage 3: Thin CLI Test Harness"]
    S3 --> S4["Stage 4: Python Specialist Workers"]
    S4 --> S5["Stage 5: Offline React Web UI"]
    S5 --> S6["Stage 6: Optimizer & Load Balancer"]
    S6 --> P2["Phase 2: Enterprise Extras"]
```

---

## 3. Quick-Reference: First → Next → Next

| Order | Stage | What We Build | Main Location | Estimated Scope |
| :---: | :--- | :--- | :--- | :--- |
| **1st** | **Stage 0** | Lock Structure 2+ layout & shared JSON schemas | `contracts/`, `docs/` | Foundation |
| **2nd** | **Stage 1** | Core spine, zero-egress guard, hash-chained audit, deny-first policy (pure Rust `std`) | `rust_daemon/crates/lc-{core,sovereignty,audit,policy}` | R1 |
| **3rd** | **Stage 2** | Manager daemon (`axum`/`tokio`) + VRAM-aware **Model Router** (Ollama Metal / vLLM CUDA) | `rust_daemon/crates/lc-{server,router}` | R2 |
| **4th** | **Stage 3** | Thin **CLI** speaking `stream-json` to daemon (loop, approvals, undo, audit check) | `rust_daemon/crates/lc-cli` | R2/R3 |
| **5th** | **Stage 4** | Python specialist workers: **OCR/P&ID**, **Hybrid RAG**, **Sandbox**, **DOCX/XLSX + LibreOffice QA** | `backend/{ocr,rag,sandbox,deliverables}` | R3 |
| **6th** | **Stage 5** | Offline **React Web UI Workbench** + Live Zero-Egress Monitor Badge + **Wi-Fi OFF** demo | `frontend/` | R4 |
| **7th** | **Stage 6** | **Model Optimizer / Load Balancer** (multi-GPU, vLLM APC sticky routing, queues, failover) | `rust_daemon/crates/lc-router`, `deploy/` | Scale-Up |
| **Later** | **Phase 2** | `.pptx` board decks, LDAP/AD/SSO, gVisor/Firecracker, optional Redis queue | Across modules | Post-MVP |

---

## 4. Detailed Stage-by-Stage Plan

### Stage 0 — Lock Structure 2+ & Shared Contracts
**Goal:** Establish a single source of truth across Rust, Python, and TypeScript with zero duplicate ownership.

**What we build:**
- `contracts/events/stream_event.schema.json` — typed `stream-json` event envelope (`model_selected`, `thought_delta`, `tool_call`, `permission_ask`, `tool_result`, `artifact_ready`, `egress_snapshot`, `task_completed`).
- `contracts/workers/worker_rpc.schema.json` — typed Rust Manager ↔ Python Worker request/response contract (carrying `trace_id`, `task_id`, `worker`, `action`, `args`, `sha256`, `qa_verified`).
- Missing skeleton folders: `config/templates/`, `docs/adrs/`, `testing/contracts/`, `testing/fixtures/`.
- Sync `docs/STRUCTURE.md` with Structure 2+ (noting Python control-plane stubs are kept temporarily until Rust R2 reaches parity, then retired cleanly).

**Why first:** Prevents schema mismatches and rework when Rust, Python, and TypeScript teams/subagents work in parallel.

**Exit Gate (Done When):**
- [ ] `contracts/` schemas exist and validate as valid JSON.
- [ ] Existing Python unit tests stay green (`7/7`).
- [ ] Zero secrets / zero egress scripts pass.

---

### Stage 1 — Core Spine & Security (`rust_daemon/` R1, Pure `std`)
**Goal:** Build the tiny, rock-solid, zero-dependency Rust security & observability kernel.

**What we build (all pure Rust `std` — zero external downloads, instant offline compile):**
- `lc-core`: YAML/profile config reader (`config/profiles/*.yaml`), typed errors, structured JSON logging with `trace_id` / `task_id`, timing spans.
- `lc-sovereignty`: Loopback/internal URL validator, SHA-256 helper, hard zero-egress assertion (`external_calls == 0`).
- `lc-audit`: Tamper-evident SHA-256 hash-chain builder & verifier (`prev_hash` → `event_hash`) + append-only JSONL writer.
- `lc-policy`: Deny-first policy evaluator (`Hooks -> DENY -> ASK -> Role/Mode -> ALLOW`) enforcing `admin`, `engineer`, and `reviewer` boundaries.

**Why before daemon/router:** Every higher layer (HTTP server, router, CLI, workers, UI) depends on `trace_id`, policy gates, audit hashing, and zero-egress enforcement.

**Exit Gate (Done When):**
- [ ] `cd rust_daemon && cargo test` passes across all 4 crates with zero warnings.
- [ ] Unit tests prove external URLs are rejected and tampered audit lines fail verification.
- [ ] Still passes existing Python `unittest` suite (`7/7`).

---

### Stage 2 — Manager Daemon & Basic VRAM-Aware Model Router (`rust_daemon/` R2)
**Goal:** Stand up the always-on local daemon and solve **PS 26117's core requirement**: automatic open-weight model selection across task types without crashing 24 GB machines.

**What we build:**
- `lc-router`:
  - Reads `config/profiles/{metal-24gb,cuda-24gb,cuda-48gb,cuda-80gb}.yaml`.
  - Auto-detects hardware (`metal` / `cuda` / `cpu`) at startup.
  - Task-to-role auto-selection (`vision`, `planner`, `coder`, `fast`, `embedder`).
  - **`single_active_heavy` swap lock** on 24 GB Metal/CUDA (evicts previous heavy model cleanly before loading the next); **`concurrent_resident`** mode on 48 GB+ CUDA.
  - Local-only `/v1/chat/completions` client (Ollama/MLX on Metal; vLLM V1 on CUDA) with structured-JSON fallback for models with `supports_tools: false`.
- `lc-server`:
  - `axum` + `tokio` HTTP/WebSocket daemon serving `/api/health`, `/api/auth/login` (local JWT + RBAC), `/api/models`, `/api/tasks`, `/api/audit/events`, `/api/network/status`, and `/ws/tasks/{id}`.
  - Live `egress_snapshot` event emitter tracking outbound calls (`must == 0`).
- `lc-agent`:
  - Thin async **Agent Loop** (max turns `20`, 3x repeated-error circuit breaker, static-first prefix caching).
  - Outer **Harness Loop** (parallel-read / serial-write scheduler, `.shadow_git/` checkpoint hook, 3-tier local compaction, lazy tool catalog).

**Why before CLI & UI:** Both the CLI and the React Web UI are *thin clients* over this single daemon. Building the router early guarantees zero hardcoded models and prevents 24 GB OOMs from day one.

**Exit Gate (Done When):**
- [ ] Daemon starts offline with **Wi-Fi OFF** on MacBook M4 Pro (`metal-24gb`).
- [ ] Automatically switches between at least **2 model roles** (e.g., `planner` vs `coder` or `vision`) driven purely by YAML config.
- [ ] `external_calls == 0` verified in `/api/network/status` and hash-chained audit logs.

---

### Stage 3 — Thin CLI Test Harness (`rust_daemon/crates/lc-cli`)
**Goal:** Ship a fast terminal client talking to `lc-server` over the exact `stream-json` contract.

**What we build:**
- `lc-cli`: single static Rust binary supporting:
  - Submitting tasks (`plan`, `request_review`, `sandbox_auto`)
  - Streaming `model_selected`, `thought_delta`, `tool_call`, `tool_result`, `egress_snapshot`
  - Answering interactive `permission_ask` approve/deny prompts
  - Listing/rolling back `.shadow_git/` checkpoints
  - Triggering audit hash-chain verification & exporting proof logs

**Why *before* the Web UI:** Testing agent loops, model swaps, permission gates, and (in Stage 4) OCR/DOCX/XLSX pipelines from the terminal takes **seconds**. We catch every real contract bug before building React screens.

**Exit Gate (Done When):**
- [ ] End-to-end coding/chat task completes via `lc-cli` with model auto-selection, approval gate, Shadow Git undo, and verified audit receipt.
- [ ] Zero direct Ollama/model calls inside `lc-cli` (strictly talks to `lc-server`).

---

### Stage 4 — Isolated Python Specialist Workers (`backend/`)
**Goal:** Deliver the **industrial PS 26117 value** — multimodal document understanding, grounded SOP retrieval, safe engineering math, and verified Word/Excel files.

**What we build (all supervised by `lc-server` via `contracts/workers/worker_rpc.schema.json`):**
1. **`backend/ocr/`:**
   - Digital PDFs → `Docling` / `PyMuPDF`
   - Scanned/handwritten pages → `PaddleOCR` / `Tesseract` → fallback to local VLM (`Qwen2.5-VL 7B`) when confidence `< 0.80`
   - **Overlapping P&ID tiling** (`1024×1024 px`, 15% overlap) with deduplicated tag coordinates (`PT-101`, `FCV-204`, etc.)
   - Upload hardening (magic-byte MIME check, 1-page-at-a-time streaming rasterization, temp cleanup for 24 GB RAM safety)
2. **`backend/rag/`:**
   - Local chunking preserving tables, tag IDs, and section headers
   - Hybrid **PostgreSQL `tsvector` (BM25 exact tag match) + `pgvector` HNSW (semantic)** fused via **RRF** with page/tile citations
3. **`backend/sandbox/`:**
   - Isolated Python calculation runner (`numpy`/`scipy`/`pandas`) inside Docker **`--network none`**, non-root, `--cap-drop ALL`, `no-new-privileges`, read-only rootfs, CPU/RAM/timeout caps
4. **`backend/deliverables/`:**
   - `.docx` Approval Note generator (`python-docx` + MRPL template)
   - `.xlsx` Workbook generator (`openpyxl` with **live Excel formulas**, never hardcoded totals)
   - **Headless LibreOffice Render-and-Verify QA Loop** (recalculates formulas, verifies zero `#REF!`/`#DIV/0!`/`#VALUE!`, renders PNG previews, seals with SHA-256)

**Cleanup step at the end of Stage 4:** Retire the redundant Python control-plane stubs (`auth`, `users`, `agent`, `tools`, `audit`, `network_monitor`, `cli`, `models/router.py`) once Rust `lc-server`/`lc-router`/`lc-agent`/`lc-cli` cover them completely.

**Exit Gate (Done When all 3 PS 26117 scenarios pass via CLI with Wi-Fi OFF):**
- [ ] **Scenario 1:** Scanned inspection report PDF → verified `approval_note_final.docx` (with citations & LibreOffice QA pass).
- [ ] **Scenario 2:** Engineering calculation in `--network none` sandbox → verified `calc_summary.xlsx` (0 formula errors).
- [ ] **Scenario 3:** High-res P&ID image → tiled VLM extraction with deduplicated tags & tile coordinates.
- [ ] Peak RAM on M4 Pro 24 GB stays ≤ **21.5 GB** without swap thrashing.

---

### Stage 5 — Offline React Web UI Workbench (`frontend/`)
**Goal:** Build the clean, locally bundled, judge-ready web workbench on top of the frozen, battle-tested daemon & worker contracts.

**What we build (zero external CDNs, zero Google Fonts — 100% locally bundled):**
- **Sovereign Shell Layout:** Persistent header with **Live Zero-Egress Monitor Badge** (`External Calls: 0`, red alert if `> 0`) + active model/VRAM/swap chip.
- **Workbench Page:** Chat + typed thought stream, file/P&ID uploader, **Plan & Tool Approval Cards** (`Approve` / `Deny`), **Shadow Git Diff & One-Click Undo**, downloadable **Artifact Preview** cards (rendered PDF/PNG previews + SHA-256 receipt).
- **Knowledge Base Page:** Upload SOPs/manuals, inspect OCR confidence, run hybrid search previews with citations.
- **Audit & Sovereignty Proof Page:** Browse hash-chained `audit_events`, inspect allowed local calls vs blocked attempts, export proof JSONL report.
- **Admin Models Page:** View hardware profile, loaded local models, VRAM usage, and swap counts (read/manage per RBAC role).

**Why after Stage 4:** Because every payload, preview image, confidence score, and error state already exists — zero UI rework.

**Exit Gate (Done When):**
- [ ] All 4 PS 26117 acceptance scenarios pass end-to-end in the browser with **Wi-Fi OFF**.
- [ ] Jest + Playwright E2E suites pass; ESLint/Prettier green.
- [ ] Zero external requests in browser DevTools Network tab AND in backend Zero-Egress Monitor.

---

### Stage 6 — Model Optimizer, Load Balancer & CUDA Scale-Up
**Goal:** Optimize *measured* bottlenecks for multi-user on-prem NVIDIA CUDA deployments (48 GB / 80 GB / multi-GPU) without bloating single-user 24 GB laptops.

**What we build:**
- **Multi-replica vLLM V1 pool routing** inside `lc-router` with health checks & automatic failover.
- **Sticky-session prefix-cache routing** to maximize **Automatic Prefix Caching (APC)** hit rates across concurrent users.
- **Priority request queue & backpressure** (interactive engineer chats vs background batch OCR/indexing).
- **Latency/throughput telemetry & benchmarks** (tokens/sec, TTFT, swap latency, APC hit %, `nvidia-smi` VRAM stability).
- **Offline deployment packaging** (`deploy/compose/compose.linux-cuda.yml`, air-gap bundle script, `backup_local.sh`).

**Why *last*:** You should only optimize and load-balance **real measured traffic and bottlenecks** — not theoretical ones.

**Exit Gate (Done When):**
- [ ] Concurrent multi-user load test passes on target CUDA profile with zero OOMs and stable APC hit rate.
- [ ] Offline air-gap install completes from pre-packaged bundle in ≤ 15 min with zero internet.

---

### Phase 2 — Post-MVP Enterprise Extensions
- `.pptx` board presentation generator + LibreOffice visual QA
- Enterprise AD / LDAP / SAML SSO adapter (plugs into existing auth boundary)
- `gVisor` / `Firecracker` microVM sandbox backend option
- Optional Redis queue adapter for large multi-node clusters
- Automated regression & accuracy eval suite across open-weight model upgrades

---

## 5. Progress Tracker

- [x] **Stage 0** — Lock Structure 2+ & `contracts/` JSON schemas
- [x] **Stage 1** — `rust_daemon/` R1 pure `std` crates (`lc-core`, `lc-sovereignty`, `lc-audit`, `lc-policy`)
- [x] **Stage 2** — `lc-server`, `lc-router`, `lc-agent` + Metal/CUDA YAML auto-selection
- [x] **Stage 3** — `lc-cli` thin terminal test harness (`stream-json`)
- [x] **Stage 4** — Python specialist workers (`ocr`, `rag`, `sandbox`, `deliverables`) + retire duplicate Python control-plane stubs
- [x] **Stage 5** — Offline React Web UI Workbench + Live Zero-Egress Proof + Wi-Fi OFF demo
- [x] **Stage 6** — Model Optimizer, multi-replica Load Balancer & CUDA scale-up
- [ ] **Phase 2** — `.pptx`, LDAP/SSO, microVM sandbox, Redis option, eval suite
