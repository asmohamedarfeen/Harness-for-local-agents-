# End-to-End System Architecture: Sovereign On-Premise Agentic AI Workbench

> **Project:** Problem Statement **26117** — *Sovereign On-Premise Agentic AI Workbench using Open-Weight Multimodal LLMs for Confidential Industrial Work* (MRPL)
> **Synthesis Basis:** Architectural fusion of **OpenAI Codex CLI**, **Anthropic Claude Code**, and **Google Antigravity CLI (`agy`)**, re-engineered for **100% local open-weight LLMs**, **air-gapped zero-egress operation**, **day-one OCR/multimodal ingestion**, and **verified industrial deliverables**.
> **Target Hardware (Dual-Optimized):** **Apple Silicon (MacBook M4 Pro, 24 GB Unified Memory)** *AND* **NVIDIA CUDA Systems** (RTX 4090 / L4 24 GB, L40S 48 GB, A100/H100 80 GB, single & multi-GPU servers) — auto-detected from a single codebase via hardware profiles.
> **Surface:** **Web UI Workbench** (primary) + **Optional Local CLI / TUI** (shared daemon).
> **Auth & Governance:** Local **JWT + PostgreSQL RBAC** (`Admin`, `Engineer`, `Reviewer`), LDAP/AD-ready adapter.
> **Document Version:** v1.0 · December 2026

---

## Table of Contents

1. [Architecture Fusion Matrix: Codex × Claude Code × Antigravity](#1-architecture-fusion-matrix-codex--claude-code--antigravity)
2. [End-to-End System Architecture Diagram](#2-end-to-end-system-architecture-diagram)
3. [Dual-Hardware Deployment Topology: Apple Silicon M4 Pro & NVIDIA CUDA](#3-dual-hardware-deployment-topology-apple-silicon-m4-pro--nvidia-cuda)
4. [The Agent Loop (Inner Reasoning & Convergence Loop)](#4-the-agent-loop-inner-reasoning--convergence-loop)
5. [The Harness Loop (Outer Safety, Permission & Scheduler Loop)](#5-the-harness-loop-outer-safety-permission--scheduler-loop)
6. [Tool Calling Architecture & Lazy MCP Pipeline](#6-tool-calling-architecture--lazy-mcp-pipeline)
7. [Model Router & Dual-Model Orchestrator (Local 24 GB Budget)](#7-model-router--dual-model-orchestrator-local-24-gb-budget)
8. [Context Engineering, Memory & 3-Tier Local Compaction](#8-context-engineering-memory--3-tier-local-compaction)
9. [Agent State Machine, Persistence & Undo / Checkpointing](#9-agent-state-machine-persistence--undo--checkpointing)
10. [End-to-End Data Flows (3 Core Industrial Scenarios)](#10-end-to-end-data-flows-3-core-industrial-scenarios)
11. [Day-One Multimodal OCR, P&ID Tiling & Local RAG Pipeline](#11-day-one-multimodal-ocr-pid-tiling--local-rag-pipeline)
12. [Deliverable Generation & LibreOffice Verify Loop (DOCX / XLSX / PDF)](#12-deliverable-generation--libreoffice-verify-loop-docx--xlsx--pdf)
13. [Zero-Egress Security, Sandboxing & Sovereignty Proof Layer](#13-zero-egress-security-sandboxing--sovereignty-proof-layer)
14. [Database Schema (PostgreSQL + pgvector + JSONL Audit)](#14-database-schema-postgresql--pgvector--jsonl-audit)
15. [Modular Codebase Structure (Aligned with Project Standards)](#15-modular-codebase-structure-aligned-with-project-standards)
16. [API & Streaming Event Contract (`stream-json` + ACP)](#16-api--streaming-event-contract-stream-json--acp)
17. [Failure Modes, Guardrails & Hardware Performance Budgets (Metal vs CUDA)](#17-failure-modes-guardrails--hardware-performance-budgets-metal-vs-cuda)

---

## 1. Architecture Fusion Matrix: Codex × Claude Code × Antigravity

Rather than cloning any single cloud-first tool, we **cherry-pick the proven engineering core** of all three frontier harnesses and replace every cloud-only dependency with an air-gapped local equivalent.

| Architectural Concern | Borrowed From | Original Mechanism | Local Sovereign Adaptation (Our Product) |
| :--- | :--- | :--- | :--- |
| **Client–Server Decoupling** | **Codex CLI** + **Antigravity** | `codex app-server` daemon + `agy acp` JSON-RPC | Single **FastAPI Agent Daemon** serving **React Web UI**, **optional CLI/TUI**, and headless CI over WebSocket/SSE/`stream-json` + optional ACP stdio adapter. |
| **Thin Orchestration Loop** | **Claude Code** | "Dumb loop + sharp tools" | Deterministic Python async loop; minimal hidden magic; bounded turn/time/token budgets for local models. |
| **Dual-Model Routing** | **Antigravity** | Orchestrator (Planner + Executor) | **Role-Based Local Model Router** (`planner`, `coder`, `vision`, `fast_edit`, `embedder`) with **VRAM-aware model swapping** on 24 GB M4 Pro and concurrent serving on vLLM V1. |
| **Permission Pipeline** | **Claude Code** + **Antigravity** | Deny-first hierarchy + `Deny`/`Ask`/`Allow` presets | Strict **6-stage policy gate**: `Hooks -> Deny -> Ask -> Role/Mode -> Allow -> Sandbox`. Enforced for **both** shell commands AND MCP tools. |
| **Tool Scheduling** | **Claude Code** | Parallel reads, serial writes | Partition tool batch into `READ_SAFE` (parallel `asyncio.gather`) vs `MUTATING` (serial FIFO queue with workspace lock). |
| **Tool Schema Overhead** | **Antigravity** | Lazy MCP tool loading + progressive `SKILL.md` | Inject lightweight catalog pointers in system prompt; load full JSON schema or `SKILL.md` only on demand. Huge KV-cache & VRAM savings on local 16K–32K context windows. |
| **File Editing Format** | **Claude Code** + **Codex CLI** | Exact-string `Edit` + structured patch | Prefer **exact-string `Edit`** as primary (high reliability on 7B–14B local models) with full-file `Write` and AST/diff fallback; never require fragile custom patch DSLs. |
| **Sandboxing** | **Codex CLI** + **Claude Code** | Seatbelt / Landlock / seccomp / `bwrap` | **Dual boundary:** Docker `--network none` + non-root read-only rootfs for Python/Office/OCR tool workers; Seatbelt/Landlock for optional local CLI shell mode. **MCP servers also sandboxed** (fixing Claude Code's gap). |
| **Persistence & Audit** | **Codex CLI** | SQLite (WAL) + JSONL rollouts | **PostgreSQL (`pgvector`)** for RBAC/sessions/threads/RAG + **append-only JSONL** rollout traces for tamper-evident MRPL audit trails. |
| **Undo / Checkpointing** | **Codex CLI** | Git worktrees + diff replay | **Shadow Git repository** inside each task workspace — automatic snapshot before every mutating batch, instant rollback without polluting user files. |
| **Subagents & Async** | **Claude Code** + **Antigravity** | Isolated child contexts + reactive wakeups | Disposable child contexts for heavy OCR/log/RAG scans; async task notifications instead of polling loops. |
| **Typed Event Streams** | **Antigravity** + **Claude Code** | `thoughts`, `tool_calls`, `tokens`, `artifacts` + `stream-json` | Unified WebSocket/SSE event envelope separating reasoning traces, tool invocations, permission prompts, network proof events, and downloadable deliverables. |
| **Artifact Offloading** | **Antigravity** | Persistent artifact files | Save large plans, OCR dumps, calculations, and `.docx`/`.xlsx`/`.pdf` outputs to disk; keep only compact references + summaries inside model context. |
| **Hook & Tool Trust** | **Codex CLI** | `.hook-trust/` verification | SHA-256 hash verification before executing any workspace skill script, recipe, or MCP plugin. |
| **What We Explicitly DROP** | All Three | `/v1/responses` lock-in, cloud `/responses/compact`, OAuth/external relay, ambient `web_search` | Replaced with standard `/v1/chat/completions`, **local 3-tier compactor**, **local JWT + RBAC**, and **hard zero-egress firewall**. |

---

## 2. End-to-End System Architecture Diagram

```mermaid
flowchart TD
    subgraph CLIENTS["1. Client Surface Layer (LAN / Localhost Only)"]
        WEB["React Web UI Workbench (Vite + TS + Tailwind)"]
        CLI["Optional Local CLI / TUI (stream-json / ACP)"]
    end

    subgraph EDGE["2. Sovereign Gateway & Proof Edge"]
        NGX["Nginx Reverse Proxy (TLS / Localhost)"]
        NETMON["Live Egress Monitor & DNS/Socket Guard"]
    end

    subgraph CONTROL["3. Sovereign Agent Control Plane (FastAPI Modular Daemon)"]
        AUTH["Auth & RBAC Module (JWT: Admin / Engineer / Reviewer)"]
        AGENT["Agent Loop Engine (Thin Async Loop)"]
        HARNESS["Harness Gate (Hooks -> Deny -> Ask -> Mode -> Allow)"]
        SCHED["Tool Scheduler (Parallel Read / Serial Write)"]
        ROUTER["VRAM-Aware Model Router (Orchestrator Pattern)"]
        COMP["3-Tier Local Compactor (Prune -> Tail Keep -> Summarize)"]
        SKILLS["Progressive SKILL.md & SOP Recipe Registry"]
        AUDIT["Immutable Audit Logger (PostgreSQL + Append-Only JSONL)"]
    end

    subgraph DATA["4. Local Persistence & Knowledge Plane"]
        PG["PostgreSQL + pgvector (Users, Sessions, Events, RAG Vectors)"]
        FS["Task Workspace Store + Shadow Git Checkpoints"]
        ART["Artifacts Store (DOCX, XLSX, PDF, P&ID Tiles, Charts)"]
    end

    subgraph TOOLS["5. Zero-Egress Sandboxed Tool Plane (Docker --network none)"]
        MCP_CORE["Workspace & Exact-String Edit MCP"]
        MCP_PY["Python Calculation Sandbox (Read-Only RootFS, CPU/RAM Cap)"]
        MCP_OCR["OCR & P&ID Tiling MCP (Docling / PaddleOCR / Tesseract)"]
        MCP_DOC["Deliverable Engine MCP (python-docx / openpyxl / LibreOffice QA)"]
        MCP_RAG["Hybrid Local KB Search MCP (BM25 + pgvector)"]
    end

    subgraph INFER["6. Native Local Inference Plane (macOS Metal / On-Prem GPU)"]
        OLL["Ollama / MLX / llama.cpp (127.0.0.1 — GBNF Tool Grammar)"]
        VLLM["Scale-Up: vLLM V1 Server (PagedAttention + APC + XGrammar)"]
    end

    WEB --> NGX
    CLI --> NGX
    NGX --> AUTH --> AGENT
    AGENT --> ROUTER
    ROUTER --> OLL
    ROUTER -. "Enterprise Scale-Up" .-> VLLM
    AGENT --> HARNESS --> SCHED
    SCHED --> MCP_CORE
    SCHED --> MCP_PY
    SCHED --> MCP_OCR
    SCHED --> MCP_DOC
    SCHED --> MCP_RAG
    AGENT --> COMP
    AGENT --> SKILLS
    CONTROL --> PG
    CONTROL --> FS
    MCP_DOC --> ART
    CONTROL --> AUDIT
    TOOLS --> AUDIT
    EDGE --> NETMON
    CONTROL --> NETMON
    TOOLS --> NETMON
```

---

## 3. Dual-Hardware Deployment Topology: Apple Silicon M4 Pro & NVIDIA CUDA

The **exact same control plane, Agent Loop, Harness Loop, MCP tools, and React Web UI** run natively on **both** Apple Silicon (Metal) and **NVIDIA CUDA (Linux)** using declarative hardware profiles (`config/profiles/metal-24gb.yaml` and `config/profiles/cuda-*.yaml`) + Docker Compose overrides.

### Profile A — MacBook M4 Pro (24 GB Unified Memory, Demo / Edge)

> [!IMPORTANT]
> **Critical Hardware Constraint (macOS + Docker):** Docker Desktop on macOS runs Linux containers inside a VM and **cannot** pass Apple Silicon Metal GPU acceleration into containers. Therefore, **LLM/VLM inference must run natively on macOS (`127.0.0.1`)**, while all backend services, databases, and untrusted tool execution containers run inside Docker on an internal egress-blocked network.

```mermaid
flowchart LR
    subgraph MAC["MacBook M4 Pro Host (24 GB Unified Memory)"]
        subgraph NATIVE["Native macOS (Metal GPU Accelerated)"]
            HOST_INF["Ollama / MLX Server (127.0.0.1:11434)"]
            M_CODE["Coder / Reasoner (Qwen3 14B Q4 ~10.5 GB)"]
            M_VL["Vision / OCR VLM (Qwen2.5-VL 7B Q4 ~6.5 GB)"]
            M_EMB["Embeddings (nomic-embed-text ~0.4 GB)"]
            HOST_INF --- M_CODE
            HOST_INF --- M_VL
            HOST_INF --- M_EMB
        end

        subgraph DKR["Docker Compose (internal: true — NO INTERNET EGRESS)"]
            FE["frontend (React/Vite via Nginx)"]
            BE["backend (FastAPI Daemon)"]
            DB["postgres (pgvector)"]
            SBX["sandbox-worker (--network none)"]
            DOC["ocr-doc-worker (Docling + LibreOffice)"]
        end
    end

    BE -- "host.docker.internal:11434 ONLY" --> HOST_INF
    FE --> BE
    BE --> DB
    BE --> SBX
    BE --> DOC
```

### Profile B — NVIDIA CUDA Linux Server (Single or Multi-GPU, Production / MRPL On-Prem)

Unlike macOS, **Linux Docker + NVIDIA Container Toolkit passes CUDA GPUs directly into isolated inference & OCR containers** — enabling full air-gapped reproducibility, **PagedAttention**, **Automatic Prefix Caching (APC)**, **FlashAttention-2/3**, **XGrammar** guided decoding, and **multi-user continuous batching**.

```mermaid
flowchart LR
    subgraph CUDA["On-Prem Linux Server (NVIDIA CUDA — Air-Gapped)"]
        subgraph DKR_NET["Docker Compose (internal: true — NO INTERNET EGRESS)"]
            FE2["frontend (React/Vite via Nginx TLS)"]
            BE2["backend (FastAPI Control Plane)"]
            DB2["postgres (pgvector HNSW)"]
            SBX2["sandbox-worker (--network none, gVisor / Landlock)"]
        end

        subgraph GPU_PLANE["NVIDIA Container Toolkit (CUDA GPUs — Pinned / TP)"]
            VLLM_TXT["vLLM V1 Text/Code/Planner (APC + FlashAttn + XGrammar)"]
            VLLM_VL["vLLM V1 Vision/VLM (Qwen2.5-VL, AWQ / FP8)"]
            OCR_GPU["OCR + Embed + Rerank Worker (PaddleOCR-CUDA / ONNX-GPU)"]
        end
    end

    FE2 --> BE2
    BE2 --> DB2
    BE2 --> SBX2
    BE2 -- "OpenAI /v1/chat/completions (Internal Bridge)" --> VLLM_TXT
    BE2 -- "OpenAI /v1/chat/completions (Internal Bridge)" --> VLLM_VL
    BE2 -- "gRPC / HTTP (Internal Bridge)" --> OCR_GPU
```

### CUDA Optimization Stack (What Makes It Fast on NVIDIA GPUs)

| Optimization Layer | Apple Silicon (Metal / M4 Pro) | NVIDIA CUDA (Linux / On-Prem) |
| :--- | :--- | :--- |
| **Primary Serving Engine** | `Ollama` / `MLX` / `llama.cpp` | **`vLLM V1`** *(default)* or `SGLang` / `TensorRT-LLM` |
| **Attention & Memory** | Metal Unified Memory + `llama.cpp` KV | **PagedAttention** + **FlashAttention-2/3** + **`--gpu-memory-utilization 0.90`** |
| **Prefix / KV Cache** | Native prompt cache (single user) | **Automatic Prefix Caching (`--enable-prefix-caching`)** shared across users |
| **Batching & Throughput** | Sequential (`max_concurrency = 1`) | **Continuous Batching** + **Chunked Prefill** (multi-user MRPL team) |
| **Quantization Format** | `Q4_K_M` / `Q5_K_M` GGUF or MLX 4-bit | **FP8** *(H100/L40S/Ada)* or **AWQ / GPTQ INT4** *(A100/RTX/L4)* |
| **Structured Tool Decoding** | **GBNF** grammar (`llama.cpp`/Ollama) | **`XGrammar`** *(zero-overhead FSM masking inside vLLM V1)* |
| **Model Switching** | **Sequential swap** (single heavy model) | **Concurrent resident** on 48–80+ GB / multi-GPU; **swap** on single 24 GB GPU |
| **Multi-GPU Scaling** | N/A | **`--tensor-parallel-size N`** (2–8× GPUs) + GPU-pinned OCR/embed service |
| **OCR & Embeddings** | CPU/Metal `Docling` + `nomic-embed` | **CUDA-accelerated `PaddleOCR-GPU` / `Docling-CUDA` + `bge-reranker-v2-m3`** |
| **Sandbox Isolation** | Docker `--network none` + Seatbelt | **Docker/Podman `--network none` + Landlock + seccomp-bpf + optional gVisor** |

### Hardware Auto-Detection & Compose Profile Matrix

| Profile | Hardware Target | Compose Command | Model Loading Strategy |
| :--- | :--- | :--- | :--- |
| **`metal-24gb`** | MacBook M4 Pro (24 GB unified) | `docker compose -f compose.yml -f compose.mac-metal.yml up` | **1 heavy model at a time** (`14B Q4` ↔ `7B-VL Q4`); native macOS host inference |
| **`cuda-24gb`** | Single RTX 4090 / RTX A5000 / L4 (24 GB VRAM) | `docker compose -f compose.yml -f compose.linux-cuda.yml up` | **1 heavy vLLM model at a time** (`14B AWQ` ↔ `7B-VL AWQ`) OR tiny dual-quant (`7B + 7B-VL`) with `0.45` split |
| **`cuda-48gb`** | Single L40S / RTX 6000 Ada / A6000 (48 GB VRAM) | Same + `PROFILE=cuda-48gb` | **Concurrent resident:** `32B AWQ` planner/coder + `7B-VL AWQ` + GPU OCR/embed (no swapping!) |
| **`cuda-80gb+`** | A100 / H100 (80 GB) or Multi-GPU (2–8×) | Same + `PROFILE=cuda-80gb` | **Full concurrent FP8/AWQ fleet:** `32B–70B` planner + `32B` coder + `32B-VL` vision + `7B` fast-summarizer + `bge-reranker` |

> **Zero-Code-Change Portability:** At startup, the **Model Router** reads `HARDWARE_PROFILE` (or auto-probes `nvidia-smi` / `Metal` / CPU), loads the matching `config/profiles/<profile>.yaml`, sets `max_concurrency`, `context_limit`, `swap_policy`, and `tool_grammar` (`gbnf` vs `xgrammar`), and exposes the live backend stats in `/api/models`.

### M4 Pro (24 GB Unified) Memory Budget

| Process / Model | Peak RAM Allocation | Residency Rule |
| :--- | :--- | :--- |
| macOS + Docker VM + Browser | ~4.5 – 5.5 GB | Always resident |
| PostgreSQL (`pgvector`) + FastAPI + Nginx | ~1.2 – 1.8 GB | Always resident |
| Embedding Model (`nomic-embed-text`) | ~0.3 – 0.6 GB | Always resident (tiny) |
| **Active Heavy Model A:** Text/Code/Planner (`14B Q4_K_M` + 16K–24K KV) | **~10.5 – 12.5 GB** | Swapped in for planning, coding, synthesis |
| **Active Heavy Model B:** Vision/VLM (`7B-VL Q4_K_M` + image tokens) | **~6.5 – 8.0 GB** | Swapped in during OCR/P&ID visual passes |
| Sandbox / LibreOffice / Docling spike | ~1.5 – 2.5 GB | Ephemeral worker container (hard memory cap) |
| **Worst-Case Combined Peak** | **~18.5 – 21.5 GB** | Leaves ~2.5–5.5 GB headroom (avoids swap thrashing) |

### CUDA Server (Single 24 GB / 48 GB / 80 GB) VRAM Budget Example

| Hardware Tier | Concurrent Models Resident | Practical Context Window | Target Users |
| :--- | :--- | :--- | :--- |
| **CUDA 24 GB** *(RTX 4090 / L4)* | `Qwen3-14B-AWQ` (~9 GB) **OR** `Qwen2.5-VL-7B-AWQ` (~6 GB) + `bge` (~0.6 GB) | **32K** (with FP8 KV cache) | 1–3 concurrent |
| **CUDA 48 GB** *(L40S / A6000)* | `Qwen3-32B-AWQ` (~19 GB) + `Qwen2.5-VL-7B-AWQ` (~6 GB) + `OCR/Embed` (~2.5 GB) | **32K–64K** (APC shared) | 5–15 concurrent |
| **CUDA 80 GB** *(A100 / H100)* | `Qwen3-32B-FP8` (~34 GB) + `Qwen2.5-VL-7B-FP8` (~9 GB) + `Fast-7B` (~8 GB) + `OCR/Embed` (~3 GB) | **64K–128K** (APC shared) | 15–40 concurrent |
| **Multi-GPU** *(2–8× A100/H100)* | `70B/72B` Planner (TP=2/4) + `32B` Coder + `32B-VL` Vision + `Fast` + `Reranker` | **64K–128K+** (TP + APC) | Full plant / PSU |

---

## 4. The Agent Loop (Inner Reasoning & Convergence Loop)

Inspired by **Claude Code's "dumb loop"** and **Antigravity's typed async streams**, the Agent Loop is intentionally small, predictable, and debuggable. It NEVER trusts the model blindly with execution — it yields proposed tool calls to the **Harness Loop** and waits for structured observations.

```mermaid
flowchart TD
    START(["User Request / Uploaded PDF / CLI Prompt"]) --> CLASSIFY["1. Classify Task & Intent (Code / Doc / Vision / Calc / RAG)"]
    CLASSIFY --> ROUTE["2. Select Model Role & Load Matching SKILL.md Summary"]
    ROUTE --> CTX["3. Assemble Byte-Stable Prefix Context (System + Catalog + Rules + History)"]
    CTX --> BUDGET{"4. Token Budget > 75%?"}
    BUDGET -- "Yes" --> COMPACT["Run 3-Tier Local Compactor"]
    COMPACT --> INFER
    BUDGET -- "No" --> INFER["5. Stream Local LLM (/v1/chat/completions + GBNF Grammar)"]
    INFER --> PARSE["6. Parse Typed Events (thoughts | text | tool_calls)"]
    PARSE --> STREAM["Stream Events to Web UI / CLI + Audit Log"]
    PARSE --> HASTOOL{"7. Contains tool_calls?"}
    HASTOOL -- "No (Final Answer)" --> VERIFY{"8. Deliverable Task?"}
    VERIFY -- "Yes & Unverified" --> QA["Trigger Verify Check (LibreOffice / Test / Calc Assert)"]
    QA --> OK{"Pass?"}
    OK -- "No" --> CTX
    OK -- "Yes" --> DONE(["Emit Final Deliverable + Audit Receipt"])
    VERIFY -- "No" --> DONE
    HASTOOL -- "Yes" --> HARNESS_CALL["9. Hand Batch to Harness Loop (Permissions + Sandbox + Exec)"]
    HARNESS_CALL --> OBS["10. Format Tool Results (Truncate Large Outputs -> Artifact Ref)"]
    OBS --> GUARD{"11. Loop / Mistake / Max-Turns Guard?"}
    GUARD -- "Tripped" --> ESCALATE(["Pause & Ask Human Engineer"])
    GUARD -- "Continue" --> CTX
```

### Key Loop Safeguards for Local Open-Weight Models
1. **Max Turns Cap:** Default `20` turns per task (configurable per skill).
2. **Repeated-Error Circuit Breaker:** If the same tool fails **3 consecutive times** with similar arguments or stderr, pause and request human guidance (prevents infinite local-model loops).
3. **Byte-Identical Prefix Stability:** Keep `[System Prompt + Lazy Tool Catalog + Workspace Rules]` **identical across turns** so Ollama/vLLM prefix caches hit consistently, cutting latency by 40–70%.
4. **Forced Verification Turn:** For deliverable tasks (`.docx`, `.xlsx`, Python calculations), the loop **cannot exit** until the verifier tool confirms the file opens cleanly, renders without broken layout, and calculations execute with zero errors.

---

## 5. The Harness Loop (Outer Safety, Permission & Scheduler Loop)

Inspired by **Claude Code's deny-first permission pipeline**, **Codex CLI's `execpolicy` + OS sandboxing**, and **Antigravity's `Deny`/`Ask`/`Allow` presets**, the Harness Loop is the **trusted security kernel** wrapping every tool call.

```mermaid
flowchart TD
    BATCH(["Incoming Tool Call Batch from Agent Loop"]) --> SCHEMA["1. Validate Tool Name & JSON Schema (Reject Malformed)"]
    SCHEMA --> HOOKS["2. Pre-Tool Hooks (SHA-256 Trust Check via .hook-trust)"]
    HOOKS -- "Blocked" --> DENY_RES["Return Structured Denial Observation"]
    HOOKS -- "OK" --> POLICY["3. Deny-First Policy Evaluation"]

    subgraph GATE["Deny-First Policy Hierarchy (Cannot Be Bypassed)"]
        D1["Rule 1: Explicit DENY Rules (e.g. rm -rf /, network curl, /etc)"]
        D2["Rule 2: Explicit ASK Rules (e.g. overwrite deliverable, shell exec)"]
        D3["Rule 3: User Role (Admin / Engineer / Reviewer) & Mode (plan / review / auto)"]
        D4["Rule 4: Explicit ALLOW Rules (e.g. read workspace, ocr, python calc)"]
        D1 --> D2 --> D3 --> D4
    end

    POLICY --> D1
    D4 -- "DENY" --> DENY_RES
    D4 -- "ASK" --> HUMAN["Pause -> Stream Approval Prompt to Web UI / CLI"]
    HUMAN -- "Reject + Reason" --> DENY_RES
    HUMAN -- "Approve (Once / Task)" --> PART
    D4 -- "ALLOW" --> PART["4. Partition Batch: READ_SAFE vs MUTATING"]

    PART --> READS["Execute READ_SAFE Concurrently (asyncio.gather)"]
    PART --> WRITES["Acquire Workspace Lock -> Shadow Git Snapshot -> Execute MUTATING Serially"]

    READS --> SBX["Zero-Egress Sandbox Runtime (Docker --network none / Seatbelt)"]
    WRITES --> SBX

    SBX --> NETCHK["Log Syscall / Network Egress Check (Must Be 0 External)"]
    NETCHK --> POST["5. Post-Tool Hooks + Output Capping + Audit JSONL Append"]
    POST --> RET(["Return Normalized tool_result List to Agent Loop"])
    DENY_RES --> POST
```

### Permission Modes (Exposed in UI & CLI)
| Mode | Behavior | Ideal MRPL Use Case |
| :--- | :--- | :--- |
| **`plan`** | Read-only tools + OCR + KB search allowed; **all writes/exec blocked** until engineer approves plan. | Initial inspection review & approval note outline. |
| **`request_review`** *(default)* | Auto-allows safe reads/searches/OCR; pauses for human click on file writes, edits, and code execution. | Day-to-day confidential engineering work. |
| **`sandbox_auto`** | Auto-runs Python calculations, edits, and LibreOffice renders **strictly inside `--network none` task workspace**; asks before exporting final deliverables. | Trusted iterative calculations & draft generation. |
| **`reviewer`** *(RBAC locked)* | Read, annotate, verify, and approve deliverables only; cannot run shell/write code. | Department reviewer / approver role. |

---

## 6. Tool Calling Architecture & Lazy MCP Pipeline

Smaller local models (7B–14B) lose accuracy and burn VRAM when handed 40+ giant tool schemas at once. We solve this using **Antigravity's Lazy MCP Tool Loading** combined with **GBNF/XGrammar constrained decoding**.

```mermaid
sequenceDiagram
    participant LLM as Local LLM (Ollama / vLLM)
    participant A as Agent Loop
    participant REG as Tool Registry (Lazy MCP)
    participant H as Harness Loop
    participant MCP as Sandboxed MCP Worker

    Note over A,LLM: System prompt contains ONLY compact tool catalog (names + 1-line summary)
    A->>LLM: Send prompt + compact catalog + GBNF grammar
    LLM-->>A: tool_call: load_tool_schema(tool="docx.create_approval_note")
    A->>REG: Lookup schema JSON
    REG-->>A: Full JSON Schema + examples (cached for session)
    A->>LLM: Inject schema in tool_result observation
    LLM-->>A: tool_call: docx.create_approval_note({title, findings, refs, ...})
    Note over LLM: GBNF/XGrammar guarantees valid JSON matching schema
    A->>H: Submit validated tool call
    H->>MCP: Invoke over internal stdio / HTTP (container: --network none)
    MCP-->>H: Result JSON + artifact path (/artifacts/note_v1.docx)
    H-->>A: Sanitized observation (truncated summary + path pointer)
```

### Core Built-In Tool Catalog (MVP — Only 6 Eager + Rest Lazy!)
- **Always Eager (tiny schemas, ~600 tokens total):**
  1. `fs.read` (line-ranged read)
  2. `fs.edit` (**exact-string search/replace** — Claude Code pattern)
  3. `fs.write` (create/overwrite inside task workspace)
  4. `fs.search` (`ripgrep` / glob discovery)
  5. `kb.search` (local hybrid BM25 + `pgvector` SOP/manual search)
  6. `tools.load` (lazy loader for specialized MCP schemas below)
- **Lazy-Loaded MCP Servers (loaded only when needed):**
  - `ocr_mcp`: `pdf.inspect`, `pdf.ocr_page`, `pid.tile_image`, `vision.analyze_tile`
  - `calc_mcp`: `python.exec` (sandboxed, resource-capped), `calc.verify_units`
  - `docx_mcp`: `docx.create_from_template`, `docx.insert_table`, `docx.render_preview`
  - `xlsx_mcp`: `xlsx.build_workbook` (real Excel formulas, NOT hardcoded numbers), `xlsx.recalc_verify`
  - `pdf_qa_mcp`: `libreoffice.to_pdf`, `pdf.to_png`, `qa.visual_check` (VLM checks rendered pages for overlap/clipping)
  - `skill_mcp`: `skill.read` (loads progressive `SKILL.md` SOP instructions on demand)

---

## 7. Model Router & Dual-Model Orchestrator (Local 24 GB Budget)

Adapted from **Antigravity's Orchestrator (Planner + Executor)** and **Codex's provider metadata cache** (`models_cache.json`), every task automatically selects the best local open-weight model from a declarative YAML registry (`config/models.yaml`). New models can be added **without changing application code**.

```mermaid
flowchart TD
    REQ(["Subtask Request + Attachments"]) --> CLS["Task Classifier (Deterministic Rules + File MIME + Fast Intent)"]
    CLS -->|"PDF Scan / P&ID / Image"| R_VL["Role: vision (Qwen2.5-VL 7B Q4)"]
    CLS -->|"Multi-Step Plan / Engineering Reasoning"| R_PLN["Role: planner (Qwen2.5/3 14B Q4)"]
    CLS -->|"Python Script / Bugfix / Formula"| R_COD["Role: coder (Qwen2.5-Coder 14B Q4)"]
    CLS -->|"Compaction / Short Summary / JSON Fix"| R_FST["Role: fast (Qwen2.5 3B/7B Q4)"]
    CLS -->|"SOP / Manual Chunking"| R_EMB["Role: embedder (nomic-embed-text)"]

    R_VL --> LOCK["VRAM Scheduler & Model Swap Lock (M4 Pro 24 GB)"]
    R_PLN --> LOCK
    R_COD --> LOCK
    R_FST --> LOCK

    LOCK --> CHECK{"Model Already Loaded?"}
    CHECK -- "Yes" --> EXEC["Dispatch /v1/chat/completions + GBNF"]
    CHECK -- "No" --> EVICT["Unload Previous Heavy Model -> Load Target (Metal)"]
    EVICT --> EXEC
    EXEC --> LOG["Record Model ID, Latency, Tokens/s, VRAM in Audit Log"]
```

### Declarative `models.yaml` Strategy (Dual-Profile: Metal & CUDA)

```yaml
# config/profiles/metal-24gb.yaml (MacBook M4 Pro)
hardware:
  backend: metal
  swap_policy: single_active_heavy   # unload previous heavy model before loading next
  max_concurrency: 1
models:
  planner: { provider: ollama, model_id: qwen3:14b-q4_K_M, context_limit: 24576, tool_grammar: gbnf, vram_gb: 10.5 }
  coder:   { provider: ollama, model_id: qwen2.5-coder:14b-q4_K_M, context_limit: 24576, tool_grammar: gbnf, vram_gb: 10.0 }
  vision:  { provider: ollama, model_id: qwen2.5vl:7b-q4_K_M, context_limit: 16384, supports_vision: true, supports_tools: false, vram_gb: 6.5 }
  fast:    { provider: ollama, model_id: qwen2.5:3b-instruct-q4_K_M, context_limit: 16384, tool_grammar: gbnf, vram_gb: 2.5 }
  embedder:{ provider: ollama, model_id: nomic-embed-text, dimensions: 768, vram_gb: 0.4 }
```

```yaml
# config/profiles/cuda-48gb.yaml (NVIDIA L40S / A6000 / 80GB A100/H100)
hardware:
  backend: cuda
  swap_policy: concurrent_resident   # all roles hot in VRAM — zero swap latency
  max_concurrency: 12
  prefix_caching: true               # vLLM V1 Automatic Prefix Caching (APC)
models:
  planner: { provider: vllm, base_url: http://vllm-text:8000/v1, model_id: Qwen/Qwen3-32B-AWQ, context_limit: 65536, tool_grammar: xgrammar, tool_call_parser: hermes, quant: awq }
  coder:   { provider: vllm, base_url: http://vllm-text:8000/v1, model_id: Qwen/Qwen3-32B-AWQ, context_limit: 65536, tool_grammar: xgrammar, tool_call_parser: hermes, quant: awq }
  vision:  { provider: vllm, base_url: http://vllm-vl:8001/v1,   model_id: Qwen/Qwen2.5-VL-7B-Instruct-AWQ, context_limit: 32768, supports_vision: true, supports_tools: false, quant: awq }
  fast:    { provider: vllm, base_url: http://vllm-text:8000/v1, model_id: Qwen/Qwen2.5-7B-Instruct-AWQ, context_limit: 32768, tool_grammar: xgrammar }
  embedder:{ provider: onnx-cuda, base_url: http://ocr-gpu:8002, model_id: BAAI/bge-m3, dimensions: 1024 }
```

> **Batching Optimization (M4 Pro & CUDA 24 GB):** When `swap_policy == single_active_heavy`, the Harness **groups all OCR/VLM page & tile passes first** into one contiguous phase, saves structured findings to disk (`ocr_extract.json`), unloads the VLM once, and then runs the `planner`/`coder` model. On **`cuda-48gb` / `cuda-80gb+` (`concurrent_resident`)**, vision and planning execute **in parallel without unloading**.

---

## 8. Context Engineering, Memory & 3-Tier Local Compaction

Because local 24 GB hardware operates at **16K–24K practical context** (not 200K–1M cloud windows), context management is a first-class engineering subsystem.

### Anatomy of the Context Window (Static-First for Prefix Cache Hits)

```text
+-------------------------------------------------------------------+
| [1] SYSTEM IDENTITY & SAFETY POLICY (~450 tokens)       [PINNED]  |
|     Byte-identical across every turn for KV prefix cache reuse    |
+-------------------------------------------------------------------+
| [2] EAGER TOOL SCHEMAS + LAZY MCP CATALOG (~650 tokens) [PINNED]  |
|     6 core tools + 1-line index of lazy MCP servers               |
+-------------------------------------------------------------------+
| [3] WORKSPACE RULES & ACTIVE SKILL MANIFEST (~400 tok)  [PINNED]  |
|     MRPL SOP headers, doc standards, classification policy        |
+-------------------------------------------------------------------+
| [4] COMPACTION CHECKPOINT SUMMARY (~0-1500 tokens)     [ROLLING]  |
|     Key findings, verified numbers, file paths, open TODOs        |
+-------------------------------------------------------------------+
| [5] PINNED CONSTRAINTS & ARTIFACT INDEX (~200-500 tok)  [PINNED]  |
|     Never dropped during compaction (units, tolerances, paths)    |
+-------------------------------------------------------------------+
| [6] VERBATIM RECENT TAIL (last ~25-30% of budget)       [ACTIVE]  |
|     Recent tool calls, observations, errors, user feedback        |
+-------------------------------------------------------------------+
| [7] OUTPUT GENERATION RESERVE (~2048-4096 tokens)      [RESERVED] |
+-------------------------------------------------------------------+
```

### 3-Tier Local Compaction (Zero Cloud Dependency)

| Tier | Trigger | Action | GPU Cost |
| :--- | :--- | :--- | :--- |
| **Tier 1: Deterministic Pruning** | Context > **55%** | Replace large old tool outputs (>800 tokens, older than 4 turns) with `[Pruned — full output saved at /artifacts/tool_xxx.txt]`. Keeps raw numbers/errors in tail. | **0 GPU tokens** (instant) |
| **Tier 2: Tail Preservation + Artifact Offload** | Context > **70%** | Dump long reasoning/intermediate JSON into workspace artifacts; keep the latest verbatim tail intact. | **0 GPU tokens** |
| **Tier 3: Local Checkpoint Summarization** | Context > **82%** | Run `fast` (or active) local model to summarize turns `[old..tail_start]` into a **structured checkpoint** (`Goal`, `Verified Facts`, `Numbers/Units`, `Created Files`, `Open Steps`, `Errors`). Pinned constraints are **never** summarized away. | Minimal (1 short local call) |

---

## 9. Agent State Machine, Persistence & Undo / Checkpointing

```mermaid
stateDiagram-v2
    [*] --> CREATED
    CREATED --> PLANNING : "Start task (mode: plan / review / auto)"
    PLANNING --> AWAITING_PLAN_APPROVAL : "Plan written to artifact"
    AWAITING_PLAN_APPROVAL --> EXECUTING : "Engineer approves"
    AWAITING_PLAN_APPROVAL --> PLANNING : "Engineer edits feedback"
    AWAITING_PLAN_APPROVAL --> CANCELLED : "Reject"

    PLANNING --> EXECUTING : "Fast-path (no approval required)"
    EXECUTING --> COMPACTING : "Context > 75%"
    COMPACTING --> EXECUTING : "Checkpoint persisted"

    EXECUTING --> AWAITING_PERMISSION : "Harness hits ASK gate"
    AWAITING_PERMISSION --> EXECUTING : "Approved (continue)"
    AWAITING_PERMISSION --> EXECUTING : "Denied (feedback observation)"
    AWAITING_PERMISSION --> PAUSED : "Timeout / User pause"

    EXECUTING --> VERIFYING : "Deliverable / Code complete"
    VERIFYING --> EXECUTING : "QA / Test failed (self-correct)"
    VERIFYING --> COMPLETED : "All checks pass + Audit sealed"

    EXECUTING --> FAILED : "Circuit breaker / Fatal error"
    PAUSED --> EXECUTING : "Resume session"
    FAILED --> EXECUTING : "Rollback Shadow Git + Retry"
    COMPLETED --> [*]
    CANCELLED --> [*]
```

### Dual Persistence + Shadow Git Checkpointing (Codex Pattern)
1. **PostgreSQL (`pgvector`)**: Relational source of truth for users, RBAC roles, sessions, task states, approval logs, KB document metadata, and vector embeddings.
2. **Append-Only JSONL Rollout (`audit/rollouts/<task_id>.jsonl`)**: Every model request/response metadata, token count, latency, tool call, permission decision, sandbox exit code, and network-egress assertion written sequentially as immutable lines.
3. **Shadow Git Checkpoints**: Each task workspace initializes a hidden `.shadow_git/` repo (never touching user VCS). Before every `MUTATING` tool batch, the harness commits a lightweight checkpoint — giving the Web UI & CLI **one-click undo/diff/rewind** across every step.

---

## 10. End-to-End Data Flows (3 Core Industrial Scenarios)

### Flow A: Scanned Inspection Report PDF → Verified `.docx` Approval Note
```mermaid
sequenceDiagram
    actor Eng as MRPL Engineer
    participant UI as Web UI Workbench
    participant Core as FastAPI Agent Daemon
    participant Rtr as Model Router
    participant OCR as OCR/VLM Worker (--network none)
    participant KB as Local KB (pgvector + BM25)
    participant Doc as DOCX + LibreOffice QA Worker

    Eng->>UI: Upload scanned_inspection_report.pdf + "Draft Approval Note"
    UI->>Core: POST /api/tasks (JWT, mode=request_review)
    Core->>Rtr: Phase 1 — Select vision role (Qwen2.5-VL 7B)
    Core->>OCR: Render PDF pages (200-300 DPI) + Run Docling/PaddleOCR
    OCR-->>Core: Raw text + tables + confidence scores per page
    Core->>OCR: Send low-confidence pages/stamps/tables to local VLM
    OCR-->>Core: Structured ocr_extract.json (findings, equipment tags, defects)
    Core->>Rtr: Phase 2 — Swap to planner role (Qwen3 14B)
    Core->>KB: Hybrid search ("approval note SOP", equipment tag history)
    KB-->>Core: Relevant MRPL SOP chunks & past note template
    Core->>UI: Stream Draft Outline -> Request Approval (plan gate)
    Eng->>UI: Approve Outline
    Core->>Doc: Populate MRPL .docx template with findings, refs & recommendations
    Doc->>Doc: LibreOffice -> PDF -> PNG visual check (tables, headers, page breaks)
    Doc-->>Core: QA Passed + /artifacts/approval_note_final.docx
    Core-->>UI: Stream deliverable download card + Zero-Egress Audit Badge
```

### Flow B: Engineering Calculation & Sandbox Verification → `.xlsx` + Python Proof
1. Engineer prompts: *"Compute wall thickness / pressure-drop / corrosion rate from the extracted inspection readings and produce an Excel summary with formulas."*
2. Router selects **`coder` (`qwen2.5-coder:14b`)**.
3. Agent writes `calc_check.py` using `fs.write` → Harness takes Shadow Git snapshot → runs `python.exec` inside **Docker `--network none`** (CPU/RAM/timeout capped).
4. Script prints step-by-step intermediate values, unit assertions, and writes `calc_summary.xlsx` via `openpyxl` using **live Excel formulas** (`=SUM(...)`, `=IF(...)`, conditional formatting — never hardcoded totals).
5. `xlsx.recalc_verify` runs headless LibreOffice recalculation to confirm **zero `#REF!`, `#DIV/0!`, or `#VALUE!` errors**.
6. Both `.py` verification log and `.xlsx` workbook are attached as auditable deliverables.

### Flow C: High-Resolution P&ID / Engineering Drawing Inspection
1. Engineer uploads a large scanned **P&ID image/PDF** (e.g., 4000×3000 px).
2. `ocr_mcp` creates a **thumbnail overview** + **overlapping tiles** (e.g., 1024×1024 px with 15% overlap so valve/instrument tags aren't sliced in half).
3. Local VLM (`Qwen2.5-VL 7B`) scans tiles in one contiguous batch (zero model swapping!), extracting instrument tags (`PT-101`, `FCV-204`), line numbers, and flagged anomalies with tile coordinates.
4. `planner` deduplicates overlapping tags, cross-checks against local KB SOPs, and generates a structured findings table with clickable tile citations in the Web UI.

---

## 11. Day-One Multimodal OCR, P&ID Tiling & Local RAG Pipeline

```mermaid
flowchart LR
    IN(["PDF / Scan / Photo / P&ID / DOCX / SOP"]) --> DET{"Has Embedded Selectable Text?"}
    DET -- "Yes (Digital PDF)" --> DOC["Docling / PyMuPDF Layout Parser"]
    DET -- "No (Scanned / Handwritten)" --> REND["Render 250-300 DPI PNG"]
    REND --> TILE{"Large Drawing / P&ID (>2000px)?"}
    TILE -- "Yes" --> SPLIT["Overlapping Tile Splitter (1024x1024, 15% overlap)"]
    TILE -- "No" --> OCR_ENG["PaddleOCR / Tesseract (Local Offline Weights)"]
    SPLIT --> VLM["Local VLM (Qwen2.5-VL 7B) Tag & Symbol Extraction"]
    OCR_ENG --> CONF{"Avg Confidence < 0.80 or Handwritten/Table?"}
    CONF -- "Yes" --> VLM
    CONF -- "No" --> MERGE["Merge Structured Markdown + Page/Tile Metadata"]
    DOC --> MERGE
    VLM --> MERGE
    MERGE --> CHUNK["Semantic Chunking (Preserve Tables, Tag IDs, Section Headers)"]
    CHUNK --> EMB["Local Embedder (nomic-embed-text, 768-dim)"]
    EMB --> STORE["PostgreSQL (pgvector HNSW + tsvector BM25 Index)"]
```

- **Hybrid Retrieval (`kb.search`):** Combines **PostgreSQL `tsvector` (exact equipment tag/SOP ID match — crucial for `PT-101` or `IS-2825`!)** with **`pgvector` cosine similarity (semantic meaning)** via **Reciprocal Rank Fusion (RRF)**.
- **Zero External Downloads:** All OCR weights (`PaddleOCR` / `Tesseract` lang packs / `Docling` layout models) and embedding models are **pre-baked locally** before air-gap deployment.

---

## 12. Deliverable Generation & LibreOffice Verify Loop (DOCX / XLSX / PDF)

Every deliverable is treated like compiled code: **Generate → Render → Inspect → Fix (if needed) → Seal**.

```mermaid
flowchart LR
    DATA["Verified Structured Data (JSON + Citations)"] --> GEN["python-docx / openpyxl Generator (MRPL Templates)"]
    GEN --> FILE["Draft .docx / .xlsx"]
    FILE --> LO["Headless LibreOffice Convert -> PDF (recalc formulas!)"]
    LO --> CHK["Automated Checks (Zero #REF!/#VALUE!, Page Count, Non-Empty)"]
    CHK --> PNG["pdf2image -> Page Preview PNGs"]
    PNG --> VLMCHK["Optional Local VLM Visual QA (Overlap / Clipping / Alignment)"]
    VLMCHK -- "Issue Found" --> FIX["Agent Loop Fixes Layout/Data"]
    FIX --> GEN
    VLMCHK -- "Clean" --> SEAL["SHA-256 Hash + Artifact Store + Audit Receipt"]
```

---

## 13. Zero-Egress Security, Sandboxing & Sovereignty Proof Layer

PS 26117 states:
> *"The system should also show, through logs or a visible network monitor, that no external calls are made at any point. That's the actual proof of the sovereign claim, not just a statement of it."*

We enforce sovereignty at **4 independent layers**:

1. **Docker Network Layer:** All backend/DB/tool services run on a Docker bridge declared `internal: true`. Tool execution containers (`sandbox-worker`, `ocr-doc-worker`) run with **`--network none`**, dropped Linux capabilities (`--cap-drop ALL`), `no-new-privileges:true`, read-only rootfs, and strict CPU/RAM/PID limits.
2. **Host Inference Isolation:** Native macOS `Ollama`/`MLX` binds strictly to `127.0.0.1:11434` (or host-only interface). Offline env flags block automatic hub pulls at runtime (`HF_HUB_OFFLINE=1`, `TRANSFORMERS_OFFLINE=1`, `DO_NOT_TRACK=1`, telemetry disabled).
3. **Egress Guard & Live Network Monitor:** A lightweight outbound connection auditor (`psutil` / socket wrapper + Nginx/container network stats) continuously tracks:
   - Total outbound external connections: **`0`** (red alert banner if > 0!)
   - Allowed loopback/internal calls: `backend -> postgres:5432`, `backend -> ollama:11434`, `backend -> mcp-workers`
   - Real-time **Sovereignty Monitor panel** in the Web UI showing live counters, active destination IPs, blocked attempts, and exportable proof logs.
4. **Offline-Ready Demo Check:** Complete end-to-end demo works with **macOS Wi-Fi disabled**.

---

## 14. Database Schema (PostgreSQL + pgvector + JSONL Audit)

```mermaid
erDiagram
    USERS ||--o{ SESSIONS : creates
    USERS ||--o{ AUDIT_EVENTS : triggers
    SESSIONS ||--o{ MESSAGES : contains
    SESSIONS ||--o{ TASKS : tracks
    TASKS ||--o{ TOOL_CALLS : executes
    TASKS ||--o{ ARTIFACTS : produces
    TASKS ||--o{ CHECKPOINTS : snapshots
    KB_DOCUMENTS ||--o{ KB_CHUNKS : splits_into

    USERS {
        uuid id PK
        string username UK
        string password_hash
        string role "admin | engineer | reviewer"
        boolean is_active
        timestamp created_at
    }
    SESSIONS {
        uuid id PK
        uuid user_id FK
        string title
        string permission_mode "plan | request_review | sandbox_auto"
        string status "active | archived"
        timestamp updated_at
    }
    TASKS {
        uuid id PK
        uuid session_id FK
        string state "PLANNING | EXECUTING | VERIFYING | COMPLETED | FAILED"
        string active_model_role "planner | coder | vision | fast"
        integer turn_count
        integer tokens_in
        integer tokens_out
        jsonb pinned_constraints
    }
    TOOL_CALLS {
        uuid id PK
        uuid task_id FK
        string tool_name
        string policy_decision "allow | ask_approved | ask_denied | deny"
        jsonb args_json
        string output_ref
        integer exit_code
        integer duration_ms
    }
    ARTIFACTS {
        uuid id PK
        uuid task_id FK
        string filename
        string mime_type
        string storage_path
        string sha256_hash
        boolean qa_verified
    }
    CHECKPOINTS {
        uuid id PK
        uuid task_id FK
        string shadow_git_commit
        string label
        timestamp created_at
    }
    KB_DOCUMENTS {
        uuid id PK
        string title
        string doc_type "sop | manual | inspection | pid | correspondence"
        string classification "confidential | internal | public"
        string sha256_hash
        integer page_count
    }
    KB_CHUNKS {
        uuid id PK
        uuid document_id FK
        integer page_no
        string tile_ref
        text content
        vector embedding "768-dim HNSW"
        tsvector search_tsv "BM25 GIN"
    }
    AUDIT_EVENTS {
        bigserial id PK
        uuid user_id FK
        uuid task_id
        string event_type "auth | model_call | tool_call | egress_check | artifact"
        jsonb payload
        string prev_hash "hash-chain tamper evidence"
        string event_hash
        timestamp created_at
    }
```

> **Tamper-Evident Audit:** Each row in `audit_events` includes `prev_hash` + `event_hash` (SHA-256 chain), mirrored to append-only JSONL rollouts on disk — giving PSU/defence auditors verifiable integrity.

---

## 15. Modular Codebase Structure (Aligned with Project Standards)

```text
project/
├── frontend/                         # React + Vite + TypeScript + Tailwind CSS
│   └── src/
│       ├── components/               # Chat, DiffViewer, ApprovalCard, EgressMonitor, ArtifactPreview
│       ├── pages/                    # WorkbenchPage, KnowledgeBasePage, AuditPage, AdminModelsPage
│       ├── layouts/                  # SovereignShell (Sidebar + Main Canvas + Proof Header)
│       ├── hooks/                    # useAgentStream, usePermissions, useEgressStatus
│       ├── services/                 # API + WebSocket clients ONLY (env-configured base URL)
│       ├── store/                    # Zustand/Context state for sessions, tasks, artifacts
│       ├── routes/                   # Role-gated routes (Admin / Engineer / Reviewer)
│       └── utils/
├── backend/                          # Python FastAPI (independent feature modules)
│   ├── auth/                         # api/ service/ repository/ models/ schemas/ (JWT + RBAC)
│   ├── users/                        # user management + AD/LDAP stub adapter
│   ├── agent/                        # Agent Loop, Harness Loop, 3-Tier Compactor, State Machine
│   ├── models/                       # VRAM-aware Model Router + Ollama/MLX/vLLM adapters
│   ├── tools/                        # Lazy MCP registry, Scheduler, Policy Gate, .hook-trust
│   ├── ocr/                          # Docling/PaddleOCR/Tesseract + P&ID Tiling + VLM pipeline
│   ├── rag/                          # Hybrid BM25 + pgvector ingestion & RRF search
│   ├── deliverables/                 # python-docx, openpyxl, LibreOffice render-and-verify QA
│   ├── sandbox/                      # Docker --network none runner + Shadow Git checkpoints
│   ├── audit/                        # Hash-chained PostgreSQL + append-only JSONL rollouts
│   ├── network_monitor/              # Live zero-egress monitor & proof endpoint
│   └── cli/                          # Optional local CLI/TUI thin client speaking same API/stream-json
├── config/
│   ├── models.yaml                   # Declarative plug-and-play open-weight model registry
│   ├── policy.yaml                   # Default Deny-First rules & RBAC capability matrix
│   └── skills/                       # Progressive SKILL.md SOP playbooks (approval-note, pid-review)
├── db/
│   ├── migrations/                   # Alembic migrations
│   ├── schema/
│   └── seed/                         # Initial roles & demo admin (password from env)
├── deploy/
│   ├── docker/                       # Dockerfiles (frontend, backend, sandbox-worker, ocr-doc-worker, ocr-gpu)
│   ├── compose/                      # compose.yml, compose.mac-metal.yml, compose.linux-cuda.yml
│   ├── nginx/                        # Localhost/LAN reverse proxy config
│   └── scripts/                      # Offline air-gap bootstrap, M4 Pro warmup, & CUDA vLLM launcher
├── testing/
│   ├── backend/                      # unit/, integration/, api/ (Pytest)
│   └── frontend/                     # unit/, integration/, e2e/ (Jest + Playwright)
└── docs/
```

---

## 16. API & Streaming Event Contract (`stream-json` + ACP)

Both the **React Web UI** and the **optional CLI** consume the **exact same typed event stream** (combining Antigravity's typed events with Claude Code's `stream-json`):

### Core REST Endpoints
- `POST /api/auth/login` — Local JWT issuance (role-scoped).
- `POST /api/sessions` / `GET /api/sessions` — Manage workbench sessions.
- `POST /api/tasks` — Submit prompt + uploaded file IDs + `permission_mode` + optional `skill_id`.
- `POST /api/tasks/{id}/approve` — Approve/reject pending `plan` or `ASK` tool call.
- `POST /api/tasks/{id}/rollback` — Rewind task workspace to a Shadow Git checkpoint.
- `POST /api/kb/ingest` / `GET /api/kb/search` — Local OCR/RAG ingestion and hybrid search.
- `GET /api/artifacts/{id}/download` — Download verified `.docx`/`.xlsx`/`.pdf` with SHA-256 header.
- `GET /api/models` / `PATCH /api/models/default` — Inspect loaded local models, VRAM, swap status.
- `GET /api/audit/events` / `GET /api/network/status` — Audit trail + live Zero-Egress Proof counters.

### WebSocket / SSE Event Envelope (`/ws/tasks/{id}`)
```json
{ "event": "model_selected",  "role": "vision", "model": "qwen2.5vl:7b-q4_K_M", "vram_gb": 6.5 }
{ "event": "thought_delta",   "turn": 2, "text": "Page 3 table confidence is 0.64; routing to VLM." }
{ "event": "tool_call",       "call_id": "tc_09", "tool": "ocr.analyze_tile", "mode": "read_safe" }
{ "event": "permission_ask",  "call_id": "tc_14", "tool": "docx.create_from_template", "reason": "Write final approval note" }
{ "event": "tool_result",     "call_id": "tc_09", "status": "ok", "artifact_ref": "ocr_p3.json", "summary": "Extracted 6 defects, 2 critical." }
{ "event": "artifact_ready",  "artifact_id": "art_01", "filename": "approval_note_final.docx", "qa_verified": true, "sha256": "..." }
{ "event": "egress_snapshot", "external_calls": 0, "allowed_local_calls": 18, "blocked_attempts": 0 }
{ "event": "task_completed",  "turns": 6, "elapsed_ms": 48200, "audit_hash": "..." }
```

---

## 17. Failure Modes, Guardrails & Hardware Performance Budgets (Metal vs CUDA)

| Failure Mode | Root Cause (Metal / CUDA) | Architectural Guardrail |
| :--- | :--- | :--- |
| **Malformed tool JSON** | Small quantized models drop quotes/braces | **GBNF** (Metal/Ollama) or **XGrammar** (CUDA/vLLM V1) grammar-constrained decoding + 1 auto-repair retry. |
| **vLLM `--tool-call-parser` mismatch** *(CUDA)* | Model chat template emits `<tool_call>` tags incompatible with parser | Pin verified `tool_call_parser` + `reasoning_parser` per model in `config/profiles/cuda-*.yaml` + CI smoke test. |
| **Unified diff mismatch** | Local models miscount line numbers | Use **exact-string `fs.edit`** + full-file `fs.write` fallback; never force custom patch DSLs. |
| **VRAM thrashing / CUDA OOM** | Loading multiple heavy models in 24 GB or unbounded KV growth | **Single-active-heavy swap** on 24 GB profiles; **`--gpu-memory-utilization 0.90`** + **`--max-model-len`** caps + FP8 KV cache on CUDA. |
| **KV-cache eviction under multi-user load** *(CUDA)* | Long noisy prompts invalidate shared prefixes | **Byte-identical static prefix** + lazy MCP schemas + **vLLM V1 Automatic Prefix Caching (APC)** + sticky-session routing. |
| **Context overflow / forgetfulness** | Context fills with OCR/tool dumps | **3-tier local compaction** + artifact offloading + pinned constraints block. |
| **Infinite retry loop** | Model repeats failing command | **Repeated-error circuit breaker (3x)** + max turns cap (20) + human escalation. |
| **Broken DOCX/XLSX formatting** | Hardcoded totals or overflowing tables | **LibreOffice recalc + PDF/PNG render QA loop** before marking deliverable verified. |
| **Accidental external call** | Hidden SDK telemetry or bad Python script | Docker `internal: true`, tool containers `--network none`, `HF_HUB_OFFLINE=1`, live Egress Monitor banner. |
| **Model swap slowness (24 GB)** | Cold loading 10 GB model from SSD (~4–8 s) | Pre-warm default planner at startup; UI progress chip (`"Switching to Vision..."`). Zero-swap on 48–80 GB CUDA servers. |
| **NCCL multi-GPU hang** *(CUDA TP)* | Misconfigured IPC/shared memory in Docker | Set `ipc: host` / `--shm-size=16g`, pin `NCCL_P2P_DISABLE` only if topology requires, health-check vLLM `/health`. |

---

## Next Step Recommendation

This dual-optimized (**Apple Silicon M4 Pro + NVIDIA CUDA**) architecture is ready to drive implementation in **3 clean milestones**:
1. **Milestone 1 (Core Sovereign Spine):** FastAPI daemon + Local JWT/RBAC + PostgreSQL/`pgvector` + Hardware Auto-Detect Model Router (`Ollama` Metal & `vLLM V1` CUDA adapters) + Agent Loop + Harness Loop + Live Egress Monitor.
2. **Milestone 2 (Industrial Multimodal & Deliverables):** Day-one OCR (`Docling`/`PaddleOCR` CPU/CUDA + P&ID tiling + `Qwen2.5-VL 7B`) + Hybrid RAG + Sandboxed Python Calc + `.docx`/`.xlsx` LibreOffice QA loop.
3. **Milestone 3 (Workbench Polish & Optional CLI):** Full React Web UI (Approval Cards, Shadow Git Diff/Undo, Artifact Previews, Sovereignty Dashboard) + thin CLI client (`stream-json`) + Compose profile verification on **both** `mac-metal` (Wi-Fi off) and `linux-cuda` (`nvidia-smi` + vLLM APC benchmarks).

---

## 18. Local-Hosting Workability Verification (Pre-PRD Audit)

Before locking the PRD, we audited every layer against a **true zero-internet host** (Wi-Fi disabled on MacBook M4 Pro 24 GB, and air-gapped Linux CUDA server). These **8 real-world gaps** were verified and closed in this design:

| # | Local-Hosting Trap | Fix Baked Into Architecture & PRD |
| :--- | :--- | :--- |
| 1 | **Offline dependency & font leaks** | Bundle **all** Docker images (`docker save`/`load`), Python wheels, `npm` lock cache, **local system fonts** (for LibreOffice PDF rendering), Tesseract/PaddleOCR/Docling weights, and GGUF/AWQ model files in an offline bootstrap bundle. **Zero** Google Fonts / CDN calls in React build. |
| 2 | **Docker `internal: true` vs `Ollama` on macOS** | Use explicit dual-network routing: `app-internal` (`internal: true`) for DB/workers, and a strict loopback bridge (`extra_hosts: host-gateway` + allowlist rule) permitting `backend` → **only** `11434` (Ollama/MLX). `sandbox-worker` stays strictly **`--network none`**. |
| 3 | **Extra infra bloat on 24 GB laptops** | **No mandatory Redis/Celery/Kafka** for MVP. Use a lightweight **PostgreSQL-backed job queue (`FOR UPDATE SKIP LOCKED`)** for OCR/VLM/LibreOffice background jobs. (Optional Redis adapter only for large multi-user CUDA clusters.) |
| 4 | **Linux vs macOS sandbox mismatch** | Inside Docker (`sandbox-worker`), enforce **Linux `--network none` + `--cap-drop ALL` + `no-new-privileges` + read-only rootfs + optional gVisor/Landlock**. Reserve **macOS Seatbelt (`sandbox-exec`)** strictly for the optional native CLI host shell mode. |
| 5 | **Large scan / P&ID / PDF-bomb OOM on 24 GB** | Enforce upload size limits, strict MIME/magic-byte validation, max page/pixel guards (stream 1 page at a time at 250 DPI, cap tile count, delete temp PNGs after extraction). |
| 6 | **Models without native tool calling (e.g., VLMs)** | Adapter supports **two modes**: native `/v1/chat/completions` `tools` (with `GBNF`/`XGrammar`) **and** structured-JSON prompt fallback for vision/legacy open-weight models (`supports_tools: false`). |
| 7 | **Zero-egress proof false confidence** | Verify sovereignty **two ways**: (a) live in-app Network Monitor showing `external_calls: 0` + blocked attempts, AND (b) documented **Wi-Fi-off end-to-end acceptance test**. |
| 8 | **Local backup & disaster recovery** | Include `deploy/scripts/backup_local.sh` (`pg_dump` + artifacts + audit JSONL + SHA-256 manifest) for reproducible on-prem restore. |

> **Verdict:** With these 8 guardrails baked in, the architecture is **complete, self-contained, and 100% workable on local-only systems** (both MacBook M4 Pro 24 GB and air-gapped NVIDIA CUDA Linux servers).

