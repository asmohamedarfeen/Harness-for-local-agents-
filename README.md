# LocalCodex — Sovereign On-Premise Agentic AI Workbench (`v3.0.0`)

LocalCodex is the reference implementation for **MRPL Problem Statement 26117**:
a sovereign, air-gapped, on-premise agentic AI workbench for confidential
industrial engineering and operations. It combines a pure-Rust control plane
(`lc-server`), isolated Python specialist workers, a React + TypeScript + Vite +
Tailwind v4 browser workbench, hardware-aware local model profiles, and
deny-first security, policy, and tamper-evident audit controls.

> **Zero External Dependencies:** LocalCodex runs 100% on loopback (`127.0.0.1`)
> or an internal air-gapped Compose network with zero cloud APIs, zero external
> CDNs, zero Google Fonts, and zero hidden telemetry (`external_calls == 0`).

---

## Architecture (Hybrid Structure 2+)

| Layer | Location | Runtime / Role |
| :--- | :--- | :--- |
| **Control Plane Daemon** | `rust_daemon/crates/lc-server/` | Pure-Rust HTTP/1.1 + SSE daemon on `http://127.0.0.1:8080` with loopback CORS, PBKDF2 auth, RBAC, persistent audit, memory manager, model router, and SSE streaming |
| **Rust Workspace Crates** | `rust_daemon/crates/` | `lc-core`, `lc-sovereignty`, `lc-audit`, `lc-policy`, `lc-router`, `lc-agent`, `lc-server`, `lc-cli` (pure `std`, offline builds) |
| **Browser Workbench** | `frontend/` | React 19 + TypeScript + Vite 6 + Tailwind CSS v4 SPA served on `http://127.0.0.1:3000` (6 workspaces + `⌘K` / `Ctrl+K` Command Palette) |
| **Specialist Workers** | `backend/` (`worker_runner.py`) | Isolated JSON-RPC (`stdin`/`stdout`) Python workers: `ocr`, `rag`, `sandbox`, `deliverables` |
| **Local Inference** | Ollama (`http://127.0.0.1:11434`) / vLLM V1 | Live local models: `qwen3.5:9b`, `qwen3.5:4b`, `glm-ocr:q8_0`, `nomic-embed-text`, optional Mac `gemma4:26b`, plus Linux CUDA `vLLM V1` profiles |
| **Contracts & Config** | `contracts/`, `config/` | Shared JSON Schemas (`stream_event`, `worker_rpc`), hardware profiles (`config/profiles/`), deny-first policy (`config/policy.yaml`), corporate deliverable templates (`config/templates/`) |
| **Storage & Deployment** | `data/`, `db/`, `deploy/` | Persistent JSONL audit, salted PBKDF2 auth store, atomic conversation memory, SQLite RAG + optional `pgvector` schema, and air-gapped Docker Compose profiles |

---

## Key Capabilities (`v3.0.0`)

- **Hardened Authentication & RBAC (`LC_DEV_AUTH=0` default):** Pure-Rust PBKDF2-HMAC-SHA256 (`100,000` iterations, 16-byte OS salt) user store in `data/auth/users.json`, initial admin bootstrap via `LC_ADMIN_USER` / `LC_ADMIN_PASSWORD`, server-enforced roles (`admin`, `engineer`, `reviewer`), and revocable HS256 JWTs (`jti` persisted in `data/auth/revoked_jtis.json`). Explicit `--dev-auth` (`LC_DEV_AUTH=1`) enables quick role login for local development only.
- **Persistent Tamper-Evident Audit & Compliance:** Every login, task, approval, tool execution, and policy decision is SHA-256 hash-chained and fsynced to `data/audit/audit.jsonl`. Startup replays and verifies the full chain (failing closed on tampering), and `GET /api/compliance/report` exports a SHA-256 sealed compliance certificate.
- **Live SSE Streaming & `RunTracePanel`:** Real-time token streaming (`POST /api/chat/stream`) and autonomous multi-turn tool loop (`POST /api/agent/run`) with cancellation, artifact download (`X-Content-SHA256`), undo, `<think>` parsing, tool duration bars, and live `egress_snapshot` proof.
- **Persistent Memory & 3-Tier Compactor:** Atomic disk persistence (`data/memory/conversations/`, `data/memory/facts.json`) with deterministic 3-tier context compaction (`55%` / `70%` / `82%`), manual `Compact`, and cross-session `[PINNED_MEMORY]` facts.
- **Docker `--network none` Sandbox & `.shadow_git/` Rollback:** Executes untrusted Python scripts inside `--network none --cap-drop ALL --read-only --security-opt no-new-privileges` containers (supporting `LC_DOCKER_RUNTIME=runsc` for gVisor), enforces strict AST safety rules, reports honest `isolation_mode` (`docker_isolated`, `subprocess_restricted`, or `blocked`), and supports `.shadow_git/` workspace checkpoints and rollback without touching user `.git/`.
- **Streaming Multi-Page PDF & Tiled P&ID OCR:** Cross-platform HEIC/HEIF → PNG conversion (`/usr/bin/sips` / `magick` / `heif-convert`), page-by-page PDF streaming (`inspect_pdf`), overlapping P&ID crop tiling with `max_tiles` OOM guard, equipment tag deduplication, and automatic low-confidence VLM escalation (`glm-ocr:q8_0` → `qwen3.5:9b`).
- **Hybrid Vector RAG (`SQLite` + optional `pgvector`):** Pure-stdlib SQLite store (`data/localcodex.db`) combining BM25 lexical scoring with 768-dim `nomic-embed-text` cosine similarity via Reciprocal Rank Fusion (RRF), plus production PostgreSQL 16 + `pgvector` HNSW schema (`db/schema/pgvector_v1.sql`).
- **Deliverables Suite & Honest LibreOffice QA:** Pure-stdlib OOXML generators for `.docx` Approval Notes, live-formula `.xlsx` Engineering Sheets, and `.pptx` Board Decks backed by corporate templates (`config/templates/`) and SHA-256 sealing, plus headless LibreOffice formula recalculation and PDF verification (`libreoffice_verified` vs honest `structural_only` fallback).

---

## Hardware Profiles & Model Stack

| Profile | Target Hardware | Swap Policy | Core Local Models |
| :--- | :--- | :--- | :--- |
| `metal-24gb` | Apple Silicon M4 Pro (24 GB) | `single_active_heavy` | `qwen3.5:9b`, `qwen3.5:4b`, `glm-ocr:q8_0`, `nomic-embed-text`, optional `gemma4:26b` |
| `cuda-8gb` | Windows NVIDIA RTX 4060 (8 GB) | `single_active_heavy` | `qwen3.5:9b` (`num_ctx <= 12288`), `qwen3.5:4b`, `glm-ocr:q8_0`, `nomic-embed-text` |
| `cuda-24gb` | Single 24 GB NVIDIA GPU | `single_active_heavy` | Local OpenAI-compatible / Ollama / vLLM endpoints |
| `cuda-48gb` | NVIDIA L40S / RTX 6000 Ada (48 GB) | `concurrent_resident` | `vLLM V1` (`Qwen/Qwen3-32B-AWQ`, `Qwen2.5-VL-7B`, `Qwen2.5-7B`, `BAAI/bge-m3`) |
| `cuda-80gb` | NVIDIA A100 / H100 (80 GB) | `concurrent_resident` | `vLLM V1` (`Qwen/Qwen3-32B-FP8`, `Qwen2.5-VL-7B-FP8`, `Qwen2.5-7B-FP8`, `BAAI/bge-m3`) |

---

## Quick Start

### 1. Pull Local Models (Ollama)

```bash
ollama pull qwen3.5:9b
ollama pull qwen3.5:4b
ollama pull glm-ocr:q8_0
ollama pull nomic-embed-text

# Optional heavy tier on Mac M4 24 GB only:
ollama pull gemma4:26b
```

### 2. Launch with One Command

**macOS / Linux (`metal-24gb` default):**

```bash
# Hardened mode (bootstraps initial admin account on first start):
LC_ADMIN_USER=admin LC_ADMIN_PASSWORD='change-me-local-admin' ./scripts/start_local.sh

# Local dev convenience (enables LC_DEV_AUTH=1 quick role login) + force UI rebuild:
./scripts/start_local.sh --dev-auth --rebuild
```

**Windows PowerShell (`cuda-8gb` default):**

```powershell
# Hardened mode:
$env:LC_ADMIN_USER = "admin"
$env:LC_ADMIN_PASSWORD = "change-me-local-admin"
.\scripts\start_local.ps1

# Local dev convenience + force UI rebuild:
.\scripts\start_local.ps1 --dev-auth --rebuild
```

Open **http://127.0.0.1:3000** in your browser. Press `Ctrl+C` to stop all local services cleanly.

For manual two-terminal startup, environment variables, and storage paths, see [docs/RUN_LOCAL.md](docs/RUN_LOCAL.md).

---

## API Summary (`lc-server` on `127.0.0.1:8080`)

| Area | Endpoints |
| :--- | :--- |
| **Health & Network** | `GET /api/health`, `GET /api/network/status`, `GET /api/models` |
| **Auth & Users** | `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me`, `POST /api/auth/users` (`admin`) |
| **Streaming & Agent** | `POST /api/chat/stream` (SSE), `POST /api/agent/run` (SSE), `POST /api/tasks`, `POST /api/tasks/{id}/approve`, `POST /api/tasks/{id}/cancel`, `POST /api/tasks/{id}/undo`, `GET /api/tasks/{id}/events` |
| **Memory & Facts** | `GET /api/conversations`, `GET /api/conversations/{id}`, `POST /api/conversations/{id}/rename`, `POST /api/conversations/{id}/compact`, `POST/DELETE /api/conversations/{id}`, `GET/POST /api/memory/facts`, `POST/DELETE /api/memory/facts/{id}`, `GET /api/memory/stats` |
| **Workers & Artifacts** | `POST /api/workers/run`, `GET /api/artifacts`, `GET /api/artifacts/download?path=...` |
| **Audit & Compliance** | `GET /api/audit/events`, `GET /api/compliance/report` (`admin` / `reviewer`) |

---

## Verification & Sovereignty Checks

Run the complete offline verification suite from the repository root:

```bash
# Rust workspace (offline)
cd rust_daemon && cargo test --offline && cd ..

# Python unit, API, integration, contract, and frontend-offline suites
python3 -m unittest discover -s testing/backend/unit -v
python3 -m unittest discover -s testing/backend/api -v
python3 -m unittest discover -s testing/backend/integration -v
python3 -m unittest discover -s testing/contracts -v
python3 -m unittest discover -s testing/frontend/unit -v

# Sovereignty, secret, and hook integrity gates
python3 scripts/verify_no_secrets.py
python3 scripts/verify_no_egress.py
./scripts/verify_hook_trust.sh

# Frontend TypeScript check & production Vite bundle
cd frontend && npm run build && cd ..
```

---

## Project Documentation

- [Running LocalCodex Locally](docs/RUN_LOCAL.md) — Env vars, auth modes, Docker/gVisor sandbox, storage layout, troubleshooting
- [CUDA Verification & Benchmark Matrix](docs/CUDA_VERIFICATION.md) — Windows RTX 4060 (`cuda-8gb`) & Linux `vLLM V1` (`cuda-48gb`/`cuda-80gb`) checklist
- [System Architecture](ARCHITECTURE.md) — Hardware topology, inference routing, and security architecture
- [Repository Structure](docs/STRUCTURE.md) — Annotated directory tree and module layout
- [Stage & Release Status](docs/stages.md) — Phase-by-phase build roadmap and verification ledger
- [Deployment Notes](deploy/README.md) — Air-gapped Dockerfiles, Nginx loopback proxy, and Compose overrides
- [Frontend Notes](frontend/README.md) — React + Vite + Tailwind v4 UI architecture
- [Worker Contracts](contracts/README.md) — Shared JSON schemas for SSE events and worker RPC
- [Changelog](CHANGELOG.md) — Full release history through `v3.0.0`
