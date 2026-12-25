# Running LocalCodex Locally (Offline / Air-Gapped)

Step-by-step guide to run **LocalCodex (`v1.0.1`)** locally with **Ollama** on:
- **MacBook M4 Pro (24 GB Unified Memory — `metal-24gb`)**
- **Windows NVIDIA RTX 4060 (8 GB VRAM — `cuda-8gb`)**

> Zero external API calls, zero cloud dependencies, zero telemetry. Everything runs on `127.0.0.1`.

---

## 1. Prerequisites

| Tool | Required For | Check Command |
| :--- | :--- | :--- |
| **Ollama** | Local LLM, vision, OCR & embeddings | `ollama --version` |
| **Python 3.11+** | Backend router, OCR/RAG/sandbox workers & tests | `python3 --version` |
| **Rust / Cargo** *(optional)* | `lc-server` daemon & `lc-cli` | `cargo --version` |
| **Docker** *(optional)* | Full air-gapped compose deployment | `docker --version` |

---

## 2. Pull the Local Models (One-Time Setup)

Make sure Ollama is running (`http://127.0.0.1:11434`), then pull the models:

### Core parity stack (Mac **and** Windows)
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

### Role-to-Model Mapping
| Role | Model ID | Size | Purpose |
| :--- | :--- | :--- | :--- |
| `planner` / `coder` / `vision` | `qwen3.5:9b` | ~7.6 GB | Multi-step planning, tool calling, code gen, P&IDs/vision |
| `fast` | `qwen3.5:4b` | ~4.0 GB | Fast routing, classification, summaries (`think: false`) |
| `ocr` | `glm-ocr:q8_0` | ~1.8 GB | Scanned PDFs, tables, formulas, inspection reports |
| `embedder` | `nomic-embed-text` | ~274 MB | Local 768-dim RAG embeddings |
| `heavy` *(Mac optional)* | `gemma4:26b` | ~16 GB | Harder planning, coding & complex vision (`single_active_heavy`) |

Config files:
- Mac M4 24 GB: `config/profiles/metal-24gb.yaml`
- Windows RTX 4060 8 GB: `config/profiles/cuda-8gb.yaml`
- Top-level registry: `config/models.yaml`

---

## 3. Run the Python Backend (Live Ollama)

### macOS / Linux (Mac M4 24 GB)
```bash
LC_DRY_RUN=0 HARDWARE_PROFILE=metal-24gb python3 -m backend.main
```

### Windows PowerShell (RTX 4060 8 GB)
```powershell
$env:LC_DRY_RUN="0"
$env:HARDWARE_PROFILE="cuda-8gb"
python -m backend.main
```

Expected output includes:
- `"llm_healthy": true`
- `"dry_run": false`
- `"registered_adapters": ["ollama@http://127.0.0.1:11434"]`
- All configured roles mapped to the models above

### Dry-Run Mode (No Ollama Needed)
```bash
python3 -m backend.main
```
*(Default `LC_DRY_RUN=1` uses deterministic stubs for offline CI and unit tests.)*

---

## 4. Quick Live Smoke Test (Generation + Embeddings)

```bash
python3 -c "
import asyncio
from backend.main import create_app_context
from backend.models.adapters.base import AdapterRequest
from backend.shared.types import ModelRole

async def smoke():
    ctx = create_app_context('metal-24gb', config_path='config/profiles/metal-24gb.yaml', dry_run=False)
    fast_spec, fast_adapter, _ = await ctx.model_router.ensure_loaded(ModelRole.FAST)
    resp = await fast_adapter.generate(AdapterRequest(
        model_id=fast_spec.model_id,
        prompt='Reply with exactly: OK',
        max_tokens=16,
        temperature=0.0,
        metadata={'think': False, 'num_ctx': 2048},
    ))
    print('FAST_REPLY:', repr(resp.text), 'latency_ms:', round(resp.latency_ms, 1))
    emb_spec, emb_adapter, _ = await ctx.model_router.ensure_loaded(ModelRole.EMBEDDER)
    vec = await emb_adapter.embed(emb_spec.model_id, 'hello localcodex')
    print('EMBED_DIM:', len(vec))
    await fast_adapter.unload(fast_spec.model_id)
    await emb_adapter.unload(emb_spec.model_id)

asyncio.run(smoke())
"
```

---

## 5. Run the Rust Daemon & Offline Web UI (Optional)

### Start `lc-server`
```bash
cd rust_daemon
cargo run -p lc-server
```

### Serve the Offline Web UI (`frontend/` — zero `node_modules`)
In a separate terminal:
```bash
python3 -m http.server 3000 --directory frontend
```
Open `http://127.0.0.1:3000` in your browser.

---

## 6. Run with Docker Compose (Mac Metal Override)

```bash
docker compose \
  -f deploy/compose/compose.yml \
  -f deploy/compose/compose.mac-metal.yml \
  up -d
```

This bridges `lc-server` strictly to the native host Ollama daemon at `http://host.docker.internal:11434` while keeping the sandbox worker on `network_mode: none`.

Stop services:
```bash
docker compose \
  -f deploy/compose/compose.yml \
  -f deploy/compose/compose.mac-metal.yml \
  down
```

---

## 7. Run Automated Tests

```bash
# Backend unit tests
python3 -m unittest discover -s testing/backend/unit -v

# Backend integration tests
python3 -m unittest discover -s testing/backend/integration -v

# Offline frontend tests
python3 -m unittest discover -s testing/frontend/unit -v
```

---

## 8. Troubleshooting

| Issue | Fix |
| :--- | :--- |
| `"llm_healthy": false` | Start Ollama (`ollama serve` or open the Ollama desktop app) and verify `curl http://127.0.0.1:11434/api/tags`. |
| Slow responses on **RTX 4060 (8 GB)** | Make sure `HARDWARE_PROFILE=cuda-8gb` is set so `num_ctx` stays capped (8K–12K) and `single_active_heavy` unloads models before switching. Close GPU-heavy background apps. |
| High RAM usage on **Mac (24 GB)** | `gemma4:26b` uses ~16 GB; let `ModelRouter` evict `qwen3.5:9b` before loading `heavy`, or unload manually with `ollama stop gemma4:26b`. |
| Remove unused Ollama models | Run `ollama list`, then `ollama rm <model-name>`. |
| Check what’s currently loaded in RAM/VRAM | Run `ollama ps`. |
