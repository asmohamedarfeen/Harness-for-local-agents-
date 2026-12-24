# Sovereign Deployment (`deploy/`)

Air-gapped, dual-optimized deployment definitions for **Apple Silicon M4 Pro (Metal)** and **NVIDIA CUDA (vLLM V1)** aligned with `ARCHITECTURE.md` Sections 3, 13, and 15.

- `docker/` — Dockerfiles for `frontend`, `backend`, `sandbox-worker` (`--network none`), `ocr-doc-worker`, and `ocr-gpu`.
- `compose/` — `compose.yml`, `compose.mac-metal.yml` (native host Ollama bridge), and `compose.linux-cuda.yml` (NVIDIA Container Toolkit + vLLM V1).
- `nginx/` — Localhost/LAN TLS reverse proxy configuration with zero external origins.
- `scripts/` — Offline bootstrap bundle loaders, M4 Pro warmup, CUDA vLLM launchers, and `backup_local.sh`.
