# Product Requirements Document (PRD)
## Sovereign On-Premise Agentic AI Workbench (`LocalCodex`)

> **Problem Statement:** **26117** — *Sovereign On-Premise Agentic AI Workbench using Open-Weight Multimodal LLMs for Confidential Industrial Work* (MRPL)
> **Companion Architecture:** [ARCHITECTURE.md](./ARCHITECTURE.md) *(verified complete for 100% offline/local hosting)*
> **Market Research Basis:** [research/README.md](./research/README.md) *(22 tools analyzed; primary core fused from **Codex CLI**, **Claude Code**, and **Antigravity CLI**)*
> **Version:** v1.0 · **Date:** December 2026 · **Status:** Ready for Implementation

---

## 1. Executive Summary & Vision

Industrial organizations such as **Mangalore Refinery and Petrochemicals Limited (MRPL)**, PSUs, defence-linked manufacturing units, and government offices handle sensitive knowledge work—inspection reports, **Piping & Instrument Diagrams (P&IDs)**, approval notes, engineering calculations, SOP reviews, and internal tool code—that **cannot** be sent to cloud AI assistants (ChatGPT/Codex, Claude, Gemini).

**Vision:** Build a **self-hosted, air-gapped, dual-hardware-optimized (Apple Silicon Metal + NVIDIA CUDA)** agentic AI workbench that delivers the **power of Codex/Claude Code/Antigravity entirely on local open-weight multimodal LLMs**—producing **verified real deliverables** (`.docx`, `.xlsx`, Python calculations, and grounded findings) with **observable proof of zero external network calls**.

---

## 2. Problem Statement & Core Pain Points

1. **Confidentiality Lockout:** Cloud AI tools violate industrial data-sovereignty policies; employees either lose hours doing routine drafting manually or silently paste confidential material into public tools.
2. **Existing Local Tools Fall Short:** Current open-source agents focus on code diffs, break on small local tool-calling models, lack day-one OCR/P&ID understanding, lack `.docx`/`.xlsx` QA pipelines, and rarely provide real OS/container sandboxing or verifiable zero-egress monitoring.
3. **Hardware Reality:** Organizations need one product that runs cleanly on a **demo/edge MacBook M4 Pro (24 GB unified memory)** *and* scales seamlessly to **on-prem NVIDIA CUDA GPU servers (24 GB / 48 GB / 80 GB / multi-GPU)** without code rewrites.

---

## 3. Goals & Non-Goals

### Goals (Must-Haves)
- **G1 — 100% Air-Gapped Sovereignty:** Run completely offline (Wi-Fi disabled / `internal: true` Docker network) with **live Network Monitor & immutable audit logs** proving `0` external calls.
- **G2 — Multi-Model Auto-Selection:** Automatically route tasks across open-weight models (`planner`, `coder`, `vision`, `fast`, `embedder`) via declarative YAML profiles; add new models with **zero code changes**.
- **G3 — Dual-Hardware Optimization:** First-class support for **MacBook M4 Pro 24 GB (Metal: Ollama/MLX)** AND **NVIDIA CUDA Linux (`vLLM V1`: PagedAttention, APC, FlashAttention, AWQ/FP8, XGrammar, multi-GPU TP)**.
- **G4 — Real Agentic Execution:** Multi-step **Agent Loop** + deny-first **Harness Loop**, parallel-read/serial-write tool scheduler, lazy MCP tool loading, 3-tier local context compaction, Shadow Git checkpoints & one-click undo.
- **G5 — Day-One Multimodal OCR & Local RAG:** Offline OCR (`Docling`/`PaddleOCR`/`Tesseract`), **overlapping P&ID tiling**, local VLM extraction, and hybrid **BM25 (`tsvector`) + `pgvector`** knowledge base grounded in local SOPs/manuals.
- **G6 — Verified Industrial Deliverables:** Generate and **verify via headless LibreOffice + sandboxed Python** real `.docx` approval notes, `.xlsx` formula-driven workbooks, and reproducible calculation logs.
- **G7 — Dual Surface (Web UI + Optional CLI):** Primary **React Web Workbench** + thin **optional local CLI/TUI** sharing the exact same FastAPI daemon and `stream-json` event contract.

### Non-Goals (Out of Scope for MVP)
- Cloud LLM fallback or external web search (`web_search`) — **explicitly forbidden**.
- Full enterprise AD/LDAP/SAML integration in MVP (provide clean adapter interface; use local JWT + PostgreSQL RBAC for MVP).
- Real-time distributed plant SCADA/DCS write control (strictly read-only document/engineering knowledge work).
- `.pptx` board deck generator (targeted for **Phase 2** right after `.docx` and `.xlsx` QA are rock-solid).
- Multi-node Kubernetes orchestration in MVP (Docker Compose profiles cover M4 Pro + single/multi-GPU CUDA hosts).

---

## 4. Target Users & RBAC Personas

| Role | Persona | Key Permissions |
| :--- | :--- | :--- |
| **`admin`** | Plant IT / AI Security Officer | Manage local users, inspect/edit `config/models.yaml` & `policy.yaml`, view global tamper-evident audit logs, export zero-egress proof reports, run offline backups. |
| **`engineer`** | Refinery / Inspection / Maintenance Engineer | Upload confidential PDFs/scans/P&IDs, run agent tasks (`plan`, `request_review`, `sandbox_auto`), approve tool/plan gates, execute sandboxed Python calcs, generate & download `.docx`/`.xlsx`, use Shadow Git undo. |
| **`reviewer`** | Department Head / Approver | Read-only access to assigned tasks, extracted citations, calculation proofs, rendered deliverable previews, audit receipts, and approve/reject comments. No shell/write execution. |

---

## 5. Functional Requirements (FR)

### 5.1 Sovereign Auth, RBAC & Session Management
- **FR-01:** Local JWT authentication (`POST /api/auth/login`) with bcrypt/argon2 password hashing, token expiration, and role enforcement (`admin`, `engineer`, `reviewer`).
- **FR-02:** Multi-session workspace isolation per user with PostgreSQL persistence, session history, rename/archive, and task resume.
- **FR-03:** Pluggable auth interface stub allowing MRPL AD/LDAP integration later without rewriting routes.

### 5.2 Multi-Model Auto-Router & Dual-Hardware Profiles
- **FR-04:** Declarative YAML registry (`config/profiles/metal-24gb.yaml`, `cuda-24gb.yaml`, `cuda-48gb.yaml`, `cuda-80gb.yaml`) defining role mappings, context limits, quantization, grammar mode (`gbnf`/`xgrammar`), and `tool_call_parser`.
- **FR-05:** Automatic task classifier routing requests across `vision`, `planner`, `coder`, `fast`, and `embedder` roles with visible model-selection badges in the UI.
- **FR-06:** **VRAM-aware swap lock** (`single_active_heavy`) on 24 GB Metal/CUDA systems (batching OCR/VLM first to avoid thrashing) and **concurrent resident** mode on 48 GB+ CUDA systems.
- **FR-07:** Hardware auto-detection at startup (`metal` / `cuda` / `cpu`) and live `/api/models` health + loaded VRAM reporting.
- **FR-08:** Support both **native tool calling** (with `GBNF`/`XGrammar`) and **structured-JSON prompt fallback** for models with `supports_tools: false` (e.g., some VLMs).

### 5.3 Agent Loop, Harness Loop & Tool Calling
- **FR-09:** Thin async **Agent Loop** streaming typed events (`model_selected`, `thought_delta`, `tool_call`, `permission_ask`, `tool_result`, `artifact_ready`, `egress_snapshot`, `task_completed`).
- **FR-10:** **Deny-first Harness Loop** evaluating every tool call—both shell and MCP—through: `Hooks (.hook-trust SHA-256) -> DENY -> ASK -> Role/Mode -> ALLOW -> Sandbox`.
- **FR-11:** Permission modes: `plan`, `request_review` *(default)*, `sandbox_auto`, and RBAC-locked `reviewer`.
- **FR-12:** **Read-parallel / Write-serial** tool scheduler (`asyncio.gather` for reads; FIFO workspace lock for mutations).
- **FR-13:** **Lazy MCP tool loading** (only 6 eager core tools: `fs.read`, `fs.edit`, `fs.write`, `fs.search`, `kb.search`, `tools.load`; domain MCP schemas loaded on demand).
- **FR-14:** **Exact-string `fs.edit`** as primary file editing primitive (with `fs.write` fallback) for high reliability on local open-weight models.
- **FR-15:** Safeguards: max turns cap (`20`), **repeated-error circuit breaker (3x)**, and forced verification turn for deliverable tasks.

### 5.4 Context Engineering, Persistence & Checkpointing
- **FR-16:** Byte-identical static-first prompt assembly (`System -> Eager Tools + Catalog -> Rules/Manifest -> Checkpoint -> Pinned Constraints -> Recent Tail`) to maximize prefix-cache hits on both Ollama and vLLM APC.
- **FR-17:** **3-tier zero-cloud local compaction** (Tier 1: deterministic output pruning at 55%; Tier 2: tail preservation + artifact offload at 70%; Tier 3: local model checkpoint summarization at 82%).
- **FR-18:** **Shadow Git repository (`.shadow_git/`)** per task workspace with automatic snapshot before every mutating batch and one-click UI/CLI diff & rollback.
- **FR-19:** Progressive **`SKILL.md`** SOP playbook loader (e.g., *Inspection-to-Approval-Note*, *Engineering Calculation*, *P&ID Review*).

### 5.5 Day-One Multimodal OCR, P&ID Tiling & Local Hybrid RAG
- **FR-20:** Local offline document ingestion supporting digital PDFs, **scanned PDFs**, handwritten notes, PNG/JPEG/TIFF images, and DOCX/TXT SOPs.
- **FR-21:** Smart routing: digital PDFs → `Docling`/`PyMuPDF`; scanned pages → `PaddleOCR`/`Tesseract` (CPU or CUDA); low-confidence (<0.80), handwritten, or complex table pages → **local VLM (`Qwen2.5-VL 7B`)**.
- **FR-22:** **Overlapping P&ID tiling** (`1024×1024 px`, 15% overlap) so valve/instrument tags (e.g., `PT-101`, `FCV-204`) are never cut across boundaries, with deduplicated findings and tile coordinates.
- **FR-23:** Upload hardening: magic-byte MIME validation, file-size/page caps, 1-page-at-a-time streaming rasterization, and temp file cleanup (prevents OOM on 24 GB systems).
- **FR-24:** Hybrid local knowledge base (`kb.search`) combining **PostgreSQL `tsvector` (BM25 exact tag/SOP match)** + **`pgvector` HNSW (semantic similarity)** via **Reciprocal Rank Fusion (RRF)** with page/section citations.

### 5.6 Sandboxed Execution & Verified Industrial Deliverables
- **FR-25:** Isolated Python calculation sandbox (`sandbox-worker`) running in Docker **`--network none`**, non-root, `--cap-drop ALL`, `no-new-privileges`, read-only rootfs, CPU/RAM/timeout caps.
- **FR-26:** **`.docx` Approval Note Generator** populating structured MRPL templates with executive summary, extracted findings, SOP citations, defect severity table, and recommended action.
- **FR-27:** **`.xlsx` Workbook Generator** using `openpyxl` with **live Excel formulas** (never hardcoded totals), units, and formatting.
- **FR-28:** **Headless LibreOffice Render-and-Verify QA Loop:** convert `.docx`/`.xlsx` → PDF (triggering formula recalculation, checking for zero `#REF!`/`#DIV/0!`/`#VALUE!` errors) → PNG page previews → optional VLM visual check before sealing artifact with SHA-256 hash.
- **FR-29:** PostgreSQL-backed background job queue (`FOR UPDATE SKIP LOCKED`) for async OCR, VLM, and LibreOffice tasks (no mandatory Redis dependency on 24 GB laptops).

### 5.7 Web UI Workbench, Optional CLI & Sovereignty Proof
- **FR-30:** **React Web UI** (100% locally bundled — zero external CDN/Google Fonts) with: Chat + Thought Stream, Plan/Tool Approval Cards, File/Artifact Preview, KB Manager, Model/VRAM Status Panel, Shadow Git Diff/Undo, Audit Explorer, and **persistent Live Zero-Egress Monitor Badge**.
- **FR-31:** **Optional Thin Local CLI/TUI** talking to the same FastAPI daemon over HTTP/`stream-json` (headless CI & terminal developer workflows).
- **FR-32:** **Live Zero-Egress Monitor (`network_monitor`):** continuously tracks external outbound connections (`must == 0`), allowed local/internal calls, and blocked attempts, with exportable proof log.
- **FR-33:** **Hash-chained tamper-evident audit log** (`audit_events` with `prev_hash`/`event_hash` + append-only JSONL rollouts).
- **FR-34:** **Local backup & restore script** (`pg_dump` + artifacts + audit JSONL + SHA-256 manifest).

---

## 6. Non-Functional Requirements (NFR)

| Category | Requirement | Target / Verification |
| :--- | :--- | :--- |
| **Sovereignty & Security** | Zero outbound internet traffic during runtime & tests | `external_calls == 0` in Network Monitor + passes **Wi-Fi OFF** end-to-end demo |
| **Memory (M4 Pro 24 GB)** | No OS swap thrashing during full PDF→DOCX workflow | Peak combined RAM ≤ **21.5 GB** (single active heavy model) |
| **VRAM (CUDA 24/48/80 GB)** | Safe multi-user GPU memory ceiling | `--gpu-memory-utilization 0.90` + FP8 KV cache; zero CUDA OOMs in smoke test |
| **Latency (M4 Pro 24 GB)** | Interactive responsiveness on 14B Q4 Metal | First token ≤ **2.5 s** (warm); model swap ≤ **10 s** with visible UI progress chip |
| **Throughput (CUDA 48–80 GB)** | Concurrent refinery engineering team | **5–40 concurrent users** via vLLM V1 Continuous Batching + APC |
| **Reliability** | Local tool-calling JSON validity | ≥ **98%** valid tool call JSON (enforced by `GBNF`/`XGrammar` + 1 auto-repair retry) |
| **Deliverable Integrity** | Formula & render accuracy | **0** spreadsheet formula errors; **100%** generated artifacts pass LibreOffice PDF open check |
| **Offline Portability** | Air-gap installation | Full install from offline bundle (`docker load` + wheels + fonts + OCR/LLM weights) with **zero internet** |
| **Auditability** | Complete traceability | Every model call, tool call, permission decision, and artifact has hash-chained audit record |

---

## 7. Core End-to-End Acceptance Flows (MVP Demo Scenarios)

1. **Scenario 1 — Scanned Inspection PDF → Verified `.docx` Approval Note** *(Multimodal + RAG + Deliverable)*
   - Upload a scanned inspection report PDF (with tables/stamps).
   - System auto-selects `vision` (`Qwen2.5-VL 7B`) → runs local OCR + VLM extraction → saves structured findings.
   - System auto-swaps to `planner` (`Qwen3 14B`) → searches local MRPL SOP KB → presents outline in `plan` mode → engineer approves.
   - System builds `approval_note_final.docx`, verifies via LibreOffice PDF/PNG render, seals SHA-256, and displays download card.
2. **Scenario 2 — Sandboxed Engineering Calculation → Verified `.xlsx` + Python Proof** *(Model Auto-Switch + Coding + Sandbox)*
   - Prompt for corrosion rate / remaining life / pressure-drop calculation from extracted readings.
   - Router switches to `coder` (`Qwen2.5-Coder 14B`) → writes Python script → executes in `--network none` sandbox → generates live-formula `calc_summary.xlsx` → LibreOffice recalc confirms zero errors.
3. **Scenario 3 — P&ID Image Review** *(Day-One Vision Tiling)*
   - Upload a high-res P&ID image (>2000 px).
   - Tiler splits into overlapping `1024×1024` tiles → VLM extracts instrument tags (`PT-101`, `FCV-204`, etc.) with tile coordinates → deduplicated findings table shown in UI.
4. **Scenario 4 — Verifiable Sovereignty Proof** *(PS 26117 Mandatory)*
   - Run Scenarios 1–3 with **Wi-Fi turned OFF** (MacBook) or isolated air-gapped bridge (CUDA).
   - Network Monitor panel displays `External Calls: 0`, lists allowed internal loopback traffic, and exports a signed/hashed audit proof JSONL report.

---

## 8. Release Milestones & Scope Breakdown

| Milestone | Scope | Exit Criteria |
| :--- | :--- | :--- |
| **M1 — Core Sovereign Spine** | FastAPI modular daemon, JWT + RBAC, PostgreSQL/`pgvector`, Hardware Auto-Detect Model Router (`Ollama` Metal + `vLLM V1` CUDA), Agent Loop + Harness Loop + Shadow Git + Live Egress Monitor | Single chat/code/edit task runs offline end-to-end with `external_calls == 0`, permission gates, and hash-chained audit logs. |
| **M2 — Multimodal OCR, RAG & Deliverables** | Local OCR (`Docling`/`PaddleOCR` CPU/CUDA + `Tesseract`), P&ID tiling, `Qwen2.5-VL 7B`, Hybrid BM25+`pgvector` RAG, `--network none` Python sandbox, `.docx`/`.xlsx` + LibreOffice QA loop | Scenarios 1, 2, and 3 pass end-to-end with verified artifacts and zero formula errors. |
| **M3 — Workbench Polish, CLI & CUDA Validation** | Complete React Web UI (all pages, Artifact Preview, Egress Dashboard, Model Swap chip), optional CLI (`stream-json`), offline bootstrap/backup scripts, `mac-metal` (Wi-Fi off) + `linux-cuda` compose verification | Full PS 26117 demo rehearsed offline; Pytest + Jest + Playwright suites green; documentation updated. |
| **Phase 2 (Post-MVP)** | `.pptx` board presentation generator, full LDAP/AD/SSO adapter, optional Redis queue for large clusters, gVisor/Firecracker microVM sandbox runner, automated eval suite | Enterprise MRPL pilot readiness. |

---

## 9. Success Metrics (KPIs)

| Metric | Target |
| :--- | :--- |
| **External Network Calls (Any Scenario)** | **0** (hard fail if > 0) |
| **Model Auto-Selection Accuracy (Code vs Doc vs Vision)** | ≥ **95%** across test suite |
| **Tool Call JSON Validity (Local Open-Weight)** | ≥ **98%** |
| **Deliverable QA Pass Rate (LibreOffice Open + Zero Formula Errors)** | **100%** of sealed artifacts |
| **End-to-End Time (10-page Scanned PDF → Verified `.docx`)** | ≤ **4 min** on M4 Pro 24 GB · ≤ **45 s** on CUDA 48/80 GB |
| **Offline Cold-Start Setup Time (From Pre-Packaged Bundle)** | ≤ **15 min** |

---

## 10. Risks & Mitigations

| Risk | Severity | Mitigation |
| :--- | :--- | :--- |
| **Local 14B/7B model hallucinating numbers in approval note** | High | Require exact source page/tile citation for every number; compute all math in sandboxed Python (never LLM mental math). |
| **24 GB Unified Memory swap/OOM during PDF + VLM** | High | Batch OCR/VLM phase first; single-active-heavy-model router lock; stream rasterization 1 page at a time; delete temp PNGs. |
| **Slow cold swaps on MacBook during live demo** | Medium | Pre-warm default planner at startup; clear UI progress chip; keep model files on internal NVMe SSD. |
| **LibreOffice layout drift vs Microsoft Word** | Medium | Bundle metric-compatible local fonts (e.g., Liberation/Noto) inside Docker image; inspect PNG previews before sealing. |
| **Hidden telemetry in third-party Python/JS packages** | High | `HF_HUB_OFFLINE=1`, `DO_NOT_TRACK=1`, Docker `internal: true`, tool workers `--network none`, continuous Egress Monitor + Wi-Fi-off test. |
| **vLLM parser mismatch on new open-weight models** | Medium | Pin verified `tool_call_parser` & `reasoning_parser` per model in `config/profiles/cuda-*.yaml` + automated smoke test on model onboarding. |

---

## 11. Definition of Done (Per Milestone)

- All services compile and run from **offline local Docker Compose profiles** (`mac-metal` and `linux-cuda`).
- Pytest (backend unit/integration/API), Jest, and Playwright (E2E) tests pass for implemented features.
- Linting & formatting pass (`Black`, `Ruff`, `isort`, `ESLint`, `Prettier`).
- **Zero hardcoded secrets**, zero `.env` commits, zero external CDN/API URLs.
- Live Egress Monitor proves **`external_calls == 0`** throughout a complete end-to-end run.
- Architecture and PRD docs remain synchronized with implementation.
