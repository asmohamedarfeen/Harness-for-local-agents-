# Running LocalCodex Locally (`v3.0.0`)

Exact steps to start **LocalCodex** (React + TypeScript + Vite UI, Rust `lc-server`, Python specialist workers, and live Ollama) completely offline on loopback (`127.0.0.1`).

> Zero external APIs, zero external CDNs, zero Google Fonts, zero telemetry (`external_calls == 0`).

---

## Quick Start (One Command)

**macOS / Linux (`metal-24gb` default):**
```bash
# Hardened mode (default LC_DEV_AUTH=0): bootstrap initial admin on first boot
LC_ADMIN_USER=admin LC_ADMIN_PASSWORD='change-me-local-admin' ./scripts/start_local.sh

# Local development mode (enables quick role login) + force frontend rebuild
./scripts/start_local.sh --dev-auth --rebuild
```

**Windows PowerShell (`cuda-8gb` default):**
```powershell
# Hardened mode (default LC_DEV_AUTH=0)
$env:LC_ADMIN_USER = "admin"
$env:LC_ADMIN_PASSWORD = "change-me-local-admin"
.\scripts\start_local.ps1

# Local development mode + force frontend rebuild
.\scripts\start_local.ps1 --dev-auth --rebuild
```

Launcher flags:
- `--dev-auth`: Sets `LC_DEV_AUTH=1` so the login screen exposes passwordless role pills (`admin`, `engineer`, `reviewer`) for rapid local testing. Omit in production or shared environments.
- `--rebuild`: Forces `npm run build` in `frontend/` even if `frontend/dist/` already exists. Launchers also auto-rebuild when `frontend/src` or `package.json` is newer than `frontend/dist/index.html`.

Open **http://127.0.0.1:3000** in your browser. Press `Ctrl+C` to stop all services cleanly.

---

## 1. Prerequisites

| Tool | Required For | Check |
| :--- | :--- | :--- |
| **Ollama** | Local LLM, vision, OCR & embeddings | `ollama --version` |
| **Rust / Cargo** | `lc-server` daemon (`127.0.0.1:8080`) | `cargo --version` |
| **Python 3.11+** | RAG, OCR, Sandbox & Deliverables workers | `python3 --version` |
| **Node.js 20+ / npm** | Building or developing the React UI (`127.0.0.1:3000`) | `node -v && npm -v` |
| **Docker (optional)** | `--network none` sandbox containers (supports `runsc` gVisor) | `docker info` |
| **LibreOffice (optional)** | Headless `.xlsx` formula recalc & `.docx`/`.pptx` PDF QA | `soffice --version` |

---

## 2. Pull the Local Models (One-Time)

Make sure Ollama is running (`http://127.0.0.1:11434`), then pull the models:

### Core stack (Mac M4 24 GB **and** Windows RTX 4060 8 GB)
```bash
ollama pull qwen3.5:9b
ollama pull qwen3.5:4b
ollama pull glm-ocr:q8_0
ollama pull nomic-embed-text
```

### Optional heavy model (Mac M4 24 GB only)
```bash
ollama pull gemma4:26b
```

Verify installed models:
```bash
ollama list
```

### Profiles
- **Mac M4 24 GB (`metal-24gb`):** `config/profiles/metal-24gb.yaml`
- **Windows RTX 4060 8 GB (`cuda-8gb`):** `config/profiles/cuda-8gb.yaml`
- **Linux NVIDIA CUDA (`cuda-24gb` / `cuda-48gb` / `cuda-80gb`):** `config/profiles/cuda-*.yaml`

---

## 3. Environment Variables & Security Controls

### Authentication & Daemon
| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `LC_JWT_SECRET` | *(required)* | HMAC-SHA256 signing key; `lc-server` fails closed if missing or empty |
| `LC_DEV_AUTH` | `0` | `0` enforces salted PBKDF2-HMAC-SHA256 passwords & server-stored roles; `1` enables dev quick-login |
| `LC_ADMIN_USER` | `admin` | Username bootstrapped on first start when `data/auth/users.json` is empty |
| `LC_ADMIN_PASSWORD` | *(unset)* | Password hashed & stored for initial admin bootstrap (use `POST /api/auth/users` afterwards) |
| `HARDWARE_PROFILE` | auto-detected | Overrides active profile (`metal-24gb`, `cuda-8gb`, `cuda-24gb`, `cuda-48gb`, `cuda-80gb`) |
| `LC_PORT` | `8080` | Loopback port for `lc-server` (`127.0.0.1:$LC_PORT`) |
| `LC_DRY_RUN` | `0` (in launchers) | `0` routes live to Ollama/vLLM; `1` runs deterministic dry-run mode |
| `LC_OLLAMA_BASE_URL` | `http://127.0.0.1:11434` | Loopback Ollama endpoint (non-loopback external URLs are blocked) |

### Sandbox Isolation (`backend/sandbox/service.py`)
| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `LC_DOCKER_SANDBOX_IMAGE` | `localcodex-sandbox:local` | Local image used for `--network none --cap-drop ALL --read-only` execution |
| `LC_USE_DOCKER_SANDBOX` | `0` | Set to `1` to force Docker container mode |
| `LC_DOCKER_RUNTIME` | *(unset)* | Optional OCI runtime (set `LC_DOCKER_RUNTIME=runsc` for gVisor on Linux) |
| `LC_ALLOW_SUBPROCESS_SANDBOX` | `1` | `1` allows AST-checked `python3 -I` fallback when Docker image/daemon is absent; set `0` to fail closed (`isolation_mode: "blocked"`) |

### Persistent Data Directories
| Path | Override Env | Contents |
| :--- | :--- | :--- |
| `data/auth/` | `LOCALCODEX_AUTH_DIR` | `users.json` (salted PBKDF2-HMAC-SHA256 user records) and `revoked_jtis.json` (logout-revoked JWT IDs) |
| `data/audit/audit.jsonl` | `LOCALCODEX_AUDIT_PATH` | Append-only SHA-256 hash-chained audit ledger (`fsync` per event; verified fail-closed on startup) |
| `data/memory/` | `LOCALCODEX_MEMORY_DIR` | `conversations/<id>.json` multi-turn threads + `facts.json` cross-session `[PINNED_MEMORY]` facts |
| `data/localcodex.db` | `LOCALCODEX_DB_PATH` | SQLite RAG database (`documents`, `document_chunks`, 768-dim embeddings) |
| `artifacts/` | — | Task-generated files and deliverables downloaded via `GET /api/artifacts/download` |

---

## 4. Manual Startup (2 Terminals)

### Terminal 1 — Start `lc-server`

**macOS / Linux:**
```bash
cd rust_daemon
cargo build -p lc-server
LC_DRY_RUN=0 \
LC_OLLAMA_BASE_URL=http://127.0.0.1:11434 \
HARDWARE_PROFILE=metal-24gb \
LC_JWT_SECRET="$(openssl rand -hex 32)" \
LC_ADMIN_USER=admin \
LC_ADMIN_PASSWORD='change-me-local-admin' \
LC_PORT=8080 \
./target/debug/lc-server
```

**Windows PowerShell (`cuda-8gb`):**
```powershell
cd rust_daemon
cargo build -p lc-server
$env:LC_DRY_RUN="0"
$env:LC_OLLAMA_BASE_URL="http://127.0.0.1:11434"
$env:HARDWARE_PROFILE="cuda-8gb"
$env:LC_JWT_SECRET=[guid]::NewGuid().ToString("N") + [guid]::NewGuid().ToString("N")
$env:LC_ADMIN_USER="admin"
$env:LC_ADMIN_PASSWORD="change-me-local-admin"
$env:LC_PORT="8080"
.\target\debug\lc-server.exe
```

Verify health:
```bash
curl -sS http://127.0.0.1:8080/api/health
# {"status":"ok","version":"0.3.0","profile_id":"metal-24gb","external_calls":0,"dev_auth":false,"audit_persisted":true,"audit_count":0}
```

### Terminal 2 — Build & Serve the React UI

```bash
cd frontend
npm install          # first time only
npm run build
cd ..
python3 -m http.server 3000 --bind 127.0.0.1 --directory frontend/dist
```

Open **http://127.0.0.1:3000** in your browser and sign in with your admin credentials (or quick role login when launched with `--dev-auth`).

*(Optional dev mode with hot reload: run `npm run dev` inside `frontend/` instead of `http.server`.)*

---

## 5. What’s Available in the UI

| View | Shortcut | Features |
| :--- | :--- | :--- |
| **Workbench** | `1` | Live Ollama SSE chat & multi-step Agent Mode, right-side `RunTracePanel` (`Route → Plan → Think → Tools → Stream`), persistent Memory Drawer (`Chats`, `Pinned Facts`, 3-tier `Compact`), image attachment (`.png`, `.jpg`, `.webp`, `.heic`/`.heif` auto-converted), artifact download & undo. |
| **Knowledge** | `2` | Persistent SQLite RAG ingestion (`.txt`, `.md`, `.csv`, `.json`, `.log`, `.yaml`, `.py`, `.sql`, `.pdf`), 768-dim `nomic-embed-text` + BM25 RRF hybrid search with equipment tag pills, and one-click **Ask Workbench**. |
| **OCR Studio** | `3` | Multi-page PDF streaming (`inspect_pdf`), overlapping P&ID tile planner & coordinate HUD, `glm-ocr:q8_0` with automatic low-confidence `qwen3.5:9b` VLM escalation, equipment tag deduplication, and **Index into Knowledge Base**. |
| **Sandbox** | `4` | Carbon Obsidian Python IDE with live isolation badge (`Docker · --network none` vs `Subprocess Restricted · AST` vs `Blocked by Policy`), `.shadow_git/` checkpoint/rollback, plus `.docx`/`.xlsx`/`.pptx` corporate template studio with honest LibreOffice QA (`LibreOffice Verified` / `XML Structure Only`) & SHA-256 download. |
| **Models** | `5` | Active hardware profile, segmented VRAM budget gauge, swap policy, residency status, and context limits. |
| **Audit** | `6` | Persistent `data/audit/audit.jsonl` viewer (`Persisted · JSONL`), SHA-256 hash-chain inspector, JSONL export, and SHA-256 sealed **Compliance Report** (`GET /api/compliance/report`). |
| **Command Palette** | `⌘K` / `Ctrl+K` | Instant keyboard navigation, status refresh, and server-revoked sign out (`POST /api/auth/logout`). |

---

## 6. Run Tests & Sovereignty Gates

```bash
# Rust workspace tests (offline)
cd rust_daemon && cargo test --offline && cd ..

# Python unit, API, integration, contract, and frontend-offline suites
python3 -m unittest discover -s testing/backend/unit -v
python3 -m unittest discover -s testing/backend/api -v
python3 -m unittest discover -s testing/backend/integration -v
python3 -m unittest discover -s testing/contracts -v
python3 -m unittest discover -s testing/frontend/unit -v

# Sovereignty & hook integrity checks
python3 scripts/verify_no_secrets.py
python3 scripts/verify_no_egress.py
./scripts/verify_hook_trust.sh

# Frontend TypeScript check + production build
cd frontend && npm run build && cd ..
```

---

## 7. Stop Everything

- Press **`Ctrl+C`** in the launcher terminal (or in Terminal 1 and Terminal 2).
- Check if any port is still bound:
  ```bash
  lsof -i :3000 -i :8080
  ```
- Unload models from RAM/VRAM if needed:
  ```bash
  ollama ps
  ollama stop qwen3.5:9b
  ollama stop gemma4:26b
  ```

---

## 8. Troubleshooting

| Issue | Fix |
| :--- | :--- |
| `LC_JWT_SECRET environment variable is required` | Set `LC_JWT_SECRET="$(openssl rand -hex 32)"` or use `./scripts/start_local.sh`. |
| Login fails with `401 password is required` | Default `LC_DEV_AUTH=0` requires a password. Bootstrap via `LC_ADMIN_USER` / `LC_ADMIN_PASSWORD` on startup, or pass `--dev-auth` for local dev. |
| Startup fails with `storage_init_failed` | `data/audit/audit.jsonl` failed hash-chain verification on boot (tampered or truncated line). Inspect or archive the corrupted audit log before restarting. |
| Login shows `Failed to fetch` | Confirm `lc-server` is running on `http://127.0.0.1:8080` and UI is opened on `http://127.0.0.1:3000` (loopback CORS allows `127.0.0.1` / `localhost`). |
| Sandbox reports `Blocked by Policy` | `LC_ALLOW_SUBPROCESS_SANDBOX=0` is set while Docker or `localcodex-sandbox:local` is unavailable. Build/load the sandbox image or unset `LC_ALLOW_SUBPROCESS_SANDBOX=0`. |
| HEIC screenshots fail on Linux/Windows | On macOS, `/usr/bin/sips` converts HEIC→PNG automatically. On Linux/Windows, install **ImageMagick** (`magick`) or **libheif** (`heif-convert`). |
| Slow responses on **RTX 4060 (8 GB)** | Ensure `HARDWARE_PROFILE=cuda-8gb` so `num_ctx` stays capped (`<= 12288`) and `single_active_heavy` unloads models between swaps. |
