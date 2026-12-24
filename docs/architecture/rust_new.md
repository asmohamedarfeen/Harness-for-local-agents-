# Rust + Python + TypeScript Architecture Analysis (`rust_new.md`)

> **Project:** Sovereign On-Premise Agentic AI Workbench (`LocalCodex`) — MRPL Problem Statement **26117**  
> **Decision Focus:** Using **Rust** as the main manager/control plane alongside **Python** specialist workers and **TypeScript** Web UI.  
> **Status:** Analysis & Blueprint (no runtime code changed yet) · **Date:** December 2026

---

## 1. Executive Verdict (TL;DR)

**Can we build the system with Rust + Python + TypeScript? Yes — and making Rust the manager is the strongest design efficiency-wise.**

- **Rust (`rust_daemon/`)** runs the fast, strict, always-on **Control Plane / Manager** (API server, permissions, policy gate, model router, audit chain, zero-egress monitor, tool scheduler, CLI).
- **Python (`backend/`)** stays strictly as **isolated specialist workers** for the 3 jobs where Python dominates (OCR/P&ID layout, Word/Excel deliverables, and sandboxed engineering math scripts).
- **TypeScript (`frontend/`)** runs the offline **React + Vite + Tailwind Web UI**.

**Why not pure Rust?** Rewriting `Docling`, `PaddleOCR`, `python-docx`, `openpyxl`, and `numpy`/`scipy` in pure Rust would slow delivery and reduce deliverable/OCR quality without helping the hot path.

---

## 2. Verified Local Toolchain Snapshot

Checked directly on this development machine:

| Tool | Installed Version | Ready For |
| :--- | :--- | :--- |
| **`rustc`** | `1.101.0` | Compiling Rust crates & binaries |
| **`cargo`** | `1.101.0` | Workspace builds & `cargo test` |
| **`Python`** | `3.12.10` | Specialist workers & existing unit tests |
| **`Node`** | `v26.8.1` | TypeScript / React Web UI |
| **`maturin`** | *not installed* | Optional (only needed if using `PyO3` Python→Rust) |

---

## 3. Simple Mental Model (The Smart Factory)

```text
  TypeScript (Web UI)     =  The Control Room Screen  (what users click & see)
  Rust (Main Manager)     =  The Plant Manager        (fast, strict, low RAM, runs the show)
  Python (Workers)        =  The Specialist Machines  (OCR, Word/Excel, math scripts)
```

### Target Architecture Diagram

```mermaid
flowchart TD
    UI["frontend/ — TypeScript + React (Offline, Zero CDN)"]
    CLI["CLI / TUI (Rust binary, optional)"]

    subgraph RUST["rust_daemon/ — THE MANAGER (Rust, Low RAM, Single Binary)"]
        API["HTTP / WebSocket API (axum + tokio)"]
        AUTH["Auth / JWT + RBAC (admin / engineer / reviewer)"]
        LOOP["Agent Loop & Harness Loop"]
        POL["Deny-First Policy Gate (DENY -> ASK -> Role -> ALLOW)"]
        SCHED["Tool Scheduler (Parallel Read / Serial Write)"]
        RTR["VRAM-Aware Model Router (Metal / CUDA Swap Lock)"]
        AUD["Hash-Chained Audit Log (SHA-256)"]
        EGR["Live Zero-Egress Monitor (external_calls == 0)"]
        SUP["Python Worker Supervisor (JSON / stdio / internal HTTP)"]
    end

    subgraph PY["backend/ — SPECIALIST WORKERS (Python, Isolated)"]
        OCR["OCR & P&ID Worker (Docling / PaddleOCR / PyMuPDF)"]
        DOC["Deliverables Worker (python-docx / openpyxl / LibreOffice QA)"]
        SBX["Calc Sandbox Worker (numpy / scipy, --network none)"]
    end

    INF["Local Inference (Ollama Metal / vLLM CUDA — /v1/chat/completions)"]

    UI --> API
    CLI --> API
    API --> AUTH --> LOOP
    LOOP --> RTR --> INF
    LOOP --> POL --> SCHED
    SCHED --> SUP
    SUP --> OCR
    SUP --> DOC
    SUP --> SBX
    RUST --> AUD
    RUST --> EGR
```

> **Key Efficiency Win:** Rust talks **directly** to Ollama / vLLM over local HTTP. Python is **not** even in the hot chat/routing/permission path — it only runs when OCR, `.docx`/`.xlsx`, or a Python calculation script is actually needed.

---

## 4. Honest Ups & Downs: Rust vs. Python

| Area | Rust | Python |
| :--- | :--- | :--- |
| **Speed & Concurrency** | **Up:** 10–50× faster, zero GIL, true multi-thread parallelism | **Down:** Slower loops, GIL limits CPU threads |
| **Idle RAM Footprint** | **Up:** ~10–30 MB idle (major win on 24 GB M4 Pro) | **Down:** ~150–400 MB idle per daemon |
| **Correctness & Safety** | **Up:** Catches null/type/race bugs at *compile time* | **Down:** Many bugs appear only at *runtime* |
| **Air-Gapped Shipping** | **Up:** Single compiled static binary (no venv issues) | **Down:** Needs Python + venv + matching wheels |
| **Learning Curve** | **Down:** Steeper curve; strict compiler slows early coding | **Up:** Fast to write, read, and prototype |
| **AI / OCR / Office Ecosystem** | **Down:** Limited ready-made OCR & Word/Excel template libs | **Up:** Best-in-class (`Docling`, `PaddleOCR`, `python-docx`, `openpyxl`, `numpy`) |
| **Debugging Experience** | **Down:** Compiler errors take practice (though very helpful) | **Up:** Instant print/traceback debugging |

---

## 5. Component-by-Component Language Ownership Matrix

| Component in `LocalCodex` (PS 26117) | Recommended Language | Why |
| :--- | :--- | :--- |
| **Main Daemon / HTTP + WS Server** | **Rust** | Tiny RAM, fast startup, safe async concurrency |
| **Agent Loop & Tool Scheduler** | **Rust** | Deterministic parallel-read / serial-write locking |
| **Deny-First Policy Gate & `.hook-trust`** | **Rust** | Strict enums & pattern matching; zero runtime surprises |
| **Zero-Egress Monitor & Sovereignty Guard** | **Rust** | Fast, trustworthy, unbypassable checks |
| **Hash-Chained Audit Log (SHA-256)** | **Rust** | Fast append/verify on large JSONL rollouts |
| **VRAM-Aware Model Router (Metal/CUDA)** | **Rust** | Atomic async swap locks, direct `/v1/chat/completions` |
| **Optional Thin CLI / TUI** | **Rust** | Instant startup, single binary |
| **OCR & P&ID Document Parsing** | **Python** | `Docling`, `PaddleOCR`, `PyMuPDF` already excel here |
| **Word / Excel Deliverables (`.docx`/`.xlsx`)** | **Python** | `python-docx` + `openpyxl` + LibreOffice formula recalc |
| **Engineering Calculation Sandbox** | **Python** | Users expect `numpy`/`scipy`/`pandas` in `--network none` |
| **Web Workbench UI** | **TypeScript** | React + Vite + Tailwind (zero CDN / offline bundle) |

---

## 6. Two Integration Patterns (Comparison)

| Pattern | How It Works | Best For |
| :--- | :--- | :--- |
| **A. Rust Manager → Python Workers** *(Target Design)* | Rust binary runs as the main server and invokes isolated Python workers over JSON/stdio or internal HTTP. | Maximum efficiency, lowest daemon RAM, strongest security boundary, matches PS 26117 air-gap goals. |
| **B. Python Manager → Rust `PyO3`/`maturin` Module** *(Optional Stepping Stone)* | Python runs the server and calls compiled Rust functions via `import localcodex_core`. | Gentle first week of Rust learning if you ever want to test Rust logic inside Python directly. |

**Recommendation:** Follow **Pattern A (Rust Manager → Python Workers)** as the real architecture, keeping R1 **pure Rust `std`** (zero external crates) so your first Rust build is fast, readable, and 100% offline.

---

## 7. Hardware & Offline Sovereignty Impact

| Hardware Profile | Impact of Rust Manager |
| :--- | :--- |
| **MacBook M4 Pro (`metal-24gb`)** | Saves ~200–400 MB of daemon RAM compared to Python/FastAPI — extra headroom for `Qwen3 14B Q4` + `Qwen2.5-VL 7B Q4` without OS swap thrashing. |
| **NVIDIA CUDA (`cuda-24gb` / `48gb` / `80gb+`)** | High concurrency (`tokio`) handles multi-user MRPL engineering teams cleanly while vLLM V1 handles GPU batching + APC. |
| **Air-Gapped Zero-Egress** | Rust daemon compiles to a single binary; zero runtime package downloads; `external_calls == 0` stays verifiable at the socket/router layer. |

---

## 8. Proposed `rust_daemon/` Cargo Workspace Structure

Keep **one tiny crate per job** so every piece is easy to read, reuse, and debug independently:

```text
rust_daemon/
├── Cargo.toml                # Workspace manifest
└── crates/
    ├── lc-core/              # Config, typed errors, trace_id logging, timing spans
    ├── lc-sovereignty/       # Loopback/internal URL validator + SHA-256 helper
    ├── lc-audit/             # Tamper-evident SHA-256 hash-chain builder & verifier
    ├── lc-policy/            # DENY -> ASK -> Role -> ALLOW policy gate
    ├── lc-router/            # (R2) VRAM-aware swap lock & Ollama/vLLM client
    └── lc-server/            # (R2) axum + tokio HTTP/WS daemon & worker supervisor
```

---

## 9. Phased Rollout Roadmap (R1 → R4)

| Phase | Scope | Dependencies | Exit Criteria |
| :--- | :--- | :--- | :--- |
| **R1 — Pure Rust Foundation** | `lc-core`, `lc-sovereignty`, `lc-audit`, `lc-policy` | **Rust `std` only** (zero downloads, instant compile) | `cargo test` green across all 4 crates |
| **R2 — Rust Manager Server** | `lc-router` + `lc-server` (`/api/health`, `/api/models`, `/api/network/status`, Ollama/vLLM HTTP client) | `axum`, `tokio`, `serde` (pre-vendored for offline builds) | Daemon runs offline, routes local model calls, logs `external_calls: 0` |
| **R3 — Python Worker Bridge** | Rust supervises existing `backend/` workers (`ocr`, `deliverables`, `sandbox`) over typed JSON | Existing Python 3.12 modules | End-to-end PDF → OCR → `.docx`/`.xlsx` verified via Rust manager |
| **R4 — TypeScript UI Hookup** | `frontend/` React workbench connects to Rust daemon's REST + `stream-json` WebSocket | React + Vite + TS (offline bundle) | Full PS 26117 demo runs end-to-end with Wi-Fi OFF |

---

## 10. Risks, Tradeoffs & Mitigations

| Risk | Mitigation |
| :--- | :--- |
| **First-time Rust learning curve** | Start R1 with `std`-only tiny crates, clear inline comments, and isolated `cargo test` suites. |
| **Slower cross-platform offline builds (Windows / macOS Metal / Linux CUDA)** | Vendor Cargo crates offline (`cargo vendor`) before air-gap deployment; build per target OS. |
| **Duplicating logic between Rust and Python** | Keep a strict boundary: Rust owns control plane/security/routing; Python owns OCR/Office/math *only*. Reuse `config/profiles/*.yaml` as the single source of truth. |
| **Debugging parallel async flows** | Pass a single `trace_id` + `task_id` from TypeScript → Rust → Python workers and log structured JSON everywhere. |

---

## 11. Easy Debugging Workflow

1. **Test each Rust crate alone:** `cargo test -p lc-sovereignty` (fast, exact line numbers).
2. **Test the whole workspace:** `cargo test` inside `rust_daemon/`.
3. **Test Python workers independently:** `python -m unittest discover -s testing/backend/unit -v`.
4. **Trace end-to-end:** Follow the shared `trace_id` across `frontend/` → `rust_daemon/` → `backend/`.
5. **Re-verify sovereignty:** Run `python scripts/verify_no_secrets.py` and `python scripts/verify_no_egress.py`.

---

## 12. How You Actually Run It (One Command — No Confusion)

You do **not** run Rust inside Python, and you do **not** manually babysit multiple backend terminals:

```text
Terminal:   cargo run                  (starts the Rust manager server)
Browser:    http://localhost:5173      (TypeScript React UI connects to Rust)
```

Runtime flow step-by-step:
1. **TypeScript (`frontend/`)** sends user requests to the **Rust** daemon over REST / WebSocket (`stream-json`).
2. **Rust (`rust_daemon/`)** checks JWT/RBAC permissions, evaluates the deny-first policy gate, verifies zero-egress rules, and logs to the SHA-256 hash-chained audit trail.
3. **Rust** talks **directly** to local **Ollama (Metal)** or **vLLM V1 (CUDA)** over `/v1/chat/completions` — Python is never in the hot chat/routing path.
4. **Rust** invokes isolated **Python (`backend/`)** specialist workers **only** when a task needs OCR (`Docling`/`PaddleOCR`), Word/Excel deliverables (`.docx`/`.xlsx` + LibreOffice QA), or a sandboxed math script (`--network none`).

---

## 13. Rust ↔ Python Worker JSON Contract (Target Example)

```json
// Request: Rust Manager -> Python Worker
{
  "trace_id": "trc_9a12f0",
  "task_id": "tsk_44b81c",
  "worker": "deliverables",
  "action": "create_approval_note",
  "args": {
    "template": "mrpl_approval_note.docx",
    "findings_path": "/workspace/ocr_extract.json"
  }
}

// Response: Python Worker -> Rust Manager
{
  "trace_id": "trc_9a12f0",
  "task_id": "tsk_44b81c",
  "status": "ok",
  "artifact_path": "/artifacts/approval_note_final.docx",
  "sha256": "<hex-digest>",
  "qa_verified": true
}
```

---

## 14. Immediate Next Step

When ready to begin **R1**, keep `backend/` intact (as the specialist worker layer), branch safely off the current work, scaffold `rust_daemon/` with pure Rust `std` crates (`lc-core`, `lc-sovereignty`, `lc-audit`, `lc-policy`), and verify everything with `cargo test`.
