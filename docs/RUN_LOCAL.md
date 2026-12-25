# Running LocalCodex Locally

Exact steps to start **LocalCodex** (React UI + Rust `lc-server` + Python workers + live Ollama) completely offline on loopback (`127.0.0.1`).

> Zero external APIs, zero cloud dependencies, zero telemetry.

---

## Quick Start (One Command)

**macOS / Linux (`metal-24gb`):**
```bash
./scripts/start_local.sh
```

**Windows PowerShell (`cuda-8gb`):**
```powershell
.\scripts\start_local.ps1
```

Then open **http://127.0.0.1:3000**. Press `Ctrl+C` to stop all services cleanly.

---

## 1. Prerequisites

| Tool | Required For | Check |
| :--- | :--- | :--- |
| **Ollama** | Local LLM, vision, OCR & embeddings | `ollama --version` |
| **Rust / Cargo** | `lc-server` daemon (`127.0.0.1:8080`) | `cargo --version` |
| **Python 3.11+** | RAG, OCR, Sandbox & Deliverables workers | `python3 --version` |
| **Node.js 20+ / npm** | Building or developing the React UI (`127.0.0.1:3000`) | `node -v && npm -v` |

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

---

## 3. Start the Entire App (2 Terminals)

### Terminal 1 — Start `lc-server` (Live Ollama + Vision + HEIC→PNG + Workers)

**macOS / Linux:**
```bash
cd rust_daemon
cargo build -p lc-server
LC_DRY_RUN=0 \
LC_OLLAMA_BASE_URL=http://127.0.0.1:11434 \
HARDWARE_PROFILE=metal-24gb \
LC_JWT_SECRET="$(openssl rand -hex 32)" \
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
$env:LC_PORT="8080"
.\target\debug\lc-server.exe
```

Verify health:
```bash
curl http://127.0.0.1:8080/api/health
# {"status":"ok","version":"0.3.0","profile_id":"metal-24gb","external_calls":0}
```

### Terminal 2 — Build & Serve the React UI

```bash
cd frontend
npm install          # first time only
npm run build
cd ..
python3 -m http.server 3000 --bind 127.0.0.1 --directory frontend/dist
```

Open **http://127.0.0.1:3000** in your browser and click **Sign in to Workbench**.

*(Optional dev mode with hot reload: run `npm run dev` inside `frontend/` instead of `http.server`.)*

---

## 4. What’s Available in the UI

| Page | Shortcut | Features |
| :--- | :--- | :--- |
| **Workbench** | `1` | Live Ollama chat, Markdown preview/raw toggle + Copy, live step & elapsed timer, **paste / drag-and-drop / attach images** (`.png`, `.jpg`, `.webp`, `.heic`/`.heif` auto-converted to PNG locally), Approval Gate, auto-saved HTML artifacts under `artifacts/<task_id>/index.html`. |
| **Knowledge Base** | `2` | Drag-and-drop / upload `.txt`, `.md`, `.csv`, `.json`, `.log`, `.yaml`, `.py`, `.sql` for local **`rag:chunk`** indexing, persistent library, **`rag:hybrid_search`** with auto-extracted equipment tags, and one-click **Ask Workbench**. |
| **Sandbox & Deliverables** | `3` | Isolated Python runner (`python3 -I`, `--network none`) with AST safety check, plus SHA-256 sealed **`.docx` Approval Note** generator. |
| **Models** | `4` | Active hardware profile, swap policy, residency status, and configured model stack. |
| **Audit Ledger** | `5` | Append-only SHA-256 hash-chained ledger showing Actor, Role, Decision, Worker/Model details, Hash, search filter, and JSONL export. |
| **Command Palette** | `⌘K` / `Ctrl+K` | Instant keyboard navigation, status refresh, and sign out. |

---

## 5. Run Standalone Python Backend Check (Optional)

```bash
LC_DRY_RUN=0 HARDWARE_PROFILE=metal-24gb python3 -m backend.main
```

---

## 6. Run Tests

```bash
# Rust daemon tests
cd rust_daemon && cargo test -p lc-server && cd ..

# Python backend tests
python3 -m unittest discover -s testing/backend/unit -v

# Frontend TypeScript check + production build
cd frontend && npm run build && cd ..
```

---

## 7. Stop Everything

- Press **`Ctrl+C`** in Terminal 1 (`lc-server`) and Terminal 2 (`frontend`).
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
| `LC_JWT_SECRET environment variable is required` | Pass `LC_JWT_SECRET="$(openssl rand -hex 32)"` when starting `lc-server`. |
| Login shows `Failed to fetch` | Confirm `lc-server` is running on `http://127.0.0.1:8080` and UI is opened on `http://127.0.0.1:3000` (loopback CORS is allowed only for `127.0.0.1` / `localhost`). |
| HEIC screenshots fail on Linux/Windows | On macOS, built-in `/usr/bin/sips` handles HEIC→PNG automatically. On Linux/Windows, install **ImageMagick** (`magick`) or **libheif** (`heif-convert`). |
| Slow responses on **RTX 4060 (8 GB)** | Set `HARDWARE_PROFILE=cuda-8gb` so `num_ctx` stays capped (8K–12K) and `single_active_heavy` unloads models between swaps. |
