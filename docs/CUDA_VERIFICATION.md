# CUDA Verification & Benchmark Matrix (`LocalCodex v3.0.0`)

Offline verification checklist and benchmark recording template for NVIDIA CUDA targets:
1. **Windows 11 + NVIDIA RTX 4060 (`cuda-8gb`)** — local Ollama parity stack (`config/profiles/cuda-8gb.yaml`).
2. **Linux + NVIDIA L40S / RTX 6000 Ada / A100 / H100 (`cuda-48gb` / `cuda-80gb`)** — `vLLM V1` + `ocr-gpu` air-gapped Compose stack (`deploy/compose/compose.linux-cuda.yml`).

> **Zero-Egress Rule:** Run all verification steps with Wi-Fi / internet disabled and confirm `external_calls == 0` in `GET /api/network/status` and `GET /api/compliance/report`.

---

## 1. Windows RTX 4060 (`cuda-8gb`) Pre-Flight Checklist

- [ ] **Driver & VRAM:** Run `nvidia-smi` and verify `8188 MiB` (8 GB) GPU is visible with no unrelated heavy VRAM consumers.
- [ ] **Ollama Models Pre-Pulled:** Confirm `ollama list` contains `qwen3.5:9b`, `qwen3.5:4b`, `glm-ocr:q8_0`, and `nomic-embed-text` (do **not** run `gemma4:26b` on 8 GB VRAM).
- [ ] **Profile & Context Guard:** Verify `HARDWARE_PROFILE=cuda-8gb` (`config/profiles/cuda-8gb.yaml`) is active so `swap_policy=single_active_heavy`, `max_concurrency=1`, and `context_limit <= 12288` prevent KV-cache spillover into system RAM.
- [ ] **Launcher Boot:** Start via `.\scripts\start_local.ps1` (hardened auth with `LC_ADMIN_USER` / `LC_ADMIN_PASSWORD`, or `--dev-auth` for local QA).
- [ ] **Health & Egress:** `Invoke-RestMethod http://127.0.0.1:8080/api/health` returns `profile_id: "cuda-8gb"`, `external_calls: 0`, `audit_persisted: true`.
- [ ] **OCR & HEIC Fallback:** Verify `magick` or `heif-convert` is installed if testing `.heic`/`.heif` uploads on Windows.
- [ ] **Sandbox Isolation:** Confirm `Docker · --network none` (Docker Desktop) or honest `Subprocess Restricted · AST` badge in Sandbox view; test `import socket` rejection.
- [ ] **Swap & Memory Pressure Check:** Run a `qwen3.5:9b` chat turn, then an `ocr` (`glm-ocr:q8_0`) extraction, then a `qwen3.5:9b` turn; monitor `ollama ps` and `nvidia-smi` to confirm clean unload/reload without OOM.

---

## 2. Linux `vLLM V1` (`cuda-48gb` / `cuda-80gb`) Pre-Flight Checklist

- [ ] **GPU & Container Toolkit:** Verify `nvidia-smi` and `docker run --rm --gpus all <local-cuda-image> nvidia-smi` work offline.
- [ ] **Pre-Staged Local Weights:** Confirm `${LC_MODELS_DIR}` (default `/opt/localcodex/models`) contains pre-staged weights (`Qwen3-32B-AWQ` / `FP8`, `Qwen2.5-VL-7B-Instruct-AWQ` / `FP8`, `BAAI/bge-m3`) and `pull_policy: never` images (`localcodex/vllm-openai:latest`, `localcodex/ocr-gpu:latest`).
- [ ] **Air-Gapped Environment Flags:** Confirm `HF_HUB_OFFLINE=1`, `TRANSFORMERS_OFFLINE=1`, `DO_NOT_TRACK=1`, and `VLLM_NO_USAGE_STATS=1` are set in `deploy/compose/compose.linux-cuda.yml` on `app-internal` (`internal: true`).
- [ ] **Prefix Caching & Tool Grammar:** Verify `vllm-text` runs with `--enable-prefix-caching`, `--enable-auto-tool-choice`, `--tool-call-parser hermes`, and `xgrammar` per `config/profiles/cuda-48gb.yaml` / `cuda-80gb.yaml`.
- [ ] **Concurrent Residency:** Verify `GET /api/models` reports `swap_policy: "concurrent_resident"` and `vllm-text` (`:8000`) + `vllm-vl` (`:8001`) + `ocr-gpu` (`:8002`) stay co-resident within `gpu_memory_utilization` (`0.65` + `0.25` + OCR).
- [ ] **gVisor Sandbox Hardening (Optional):** Set `LC_DOCKER_RUNTIME=runsc` and `LC_ALLOW_SUBPROCESS_SANDBOX=0`; confirm `runtime_status` reports `"runtime": "runsc"` and network calls fail inside container.
- [ ] **Audit & Compliance Seal:** Confirm `data/audit/audit.jsonl` survives container restart and `GET /api/compliance/report` returns `zero_egress: true`, `external_calls: 0`, `audit_chain_valid: true`.

---

## 3. Benchmark Results Template

Run the offline golden OCR & RAG evaluation harness before recording results:

```bash
python testing/eval/golden_ocr_eval.py --mode offline
```

Record measured results on target hardware under offline conditions (repeat 3 runs and record median):

| Profile / GPU | Model / Role | `TTFT` (ms) | Decode (`tokens/sec`) | VRAM Swap Latency (ms) | `CER` | `WER` | Tag Recall | Table Retention | RAG `recall@5` | Abstention Acc. | `external_calls` | Status |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| `cuda-8gb` (RTX 4060 8 GB) | `qwen3.5:9b` (`planner`/`coder`, `num_ctx=12288`) | `_TBD_` | `_TBD_` | `_TBD_` | `—` | `—` | `—` | `—` | `—` | `—` | `0` | Pending |
| `cuda-8gb` (RTX 4060 8 GB) | `qwen3.5:4b` (`fast`, `think=false`) | `_TBD_` | `_TBD_` | `_TBD_` | `—` | `—` | `—` | `—` | `—` | `—` | `0` | Pending |
| `cuda-8gb` (RTX 4060 8 GB) | `glm-ocr:q8_0` (`ocr`) + `nomic-embed-text` | `_TBD_` | `—` | `_TBD_` | `_TBD_` | `_TBD_` | `_TBD_` | `_TBD_` | `_TBD_` | `_TBD_` | `0` | Pending |
| `cuda-48gb` (L40S / A6000 48 GB) | `Qwen/Qwen3-32B-AWQ` (`vLLM V1`, APC on) | `_TBD_` | `_TBD_` | `0` (resident) | `—` | `—` | `—` | `—` | `—` | `—` | `0` | Pending |
| `cuda-48gb` (L40S / A6000 48 GB) | `Qwen/Qwen2.5-VL-7B-Instruct-AWQ` + `BAAI/bge-m3` | `_TBD_` | `_TBD_` | `0` (resident) | `_TBD_` | `_TBD_` | `_TBD_` | `_TBD_` | `_TBD_` | `_TBD_` | `0` | Pending |
| `cuda-80gb` (A100 / H100 80 GB) | `Qwen/Qwen3-32B-FP8` (`vLLM V1`, APC on) | `_TBD_` | `_TBD_` | `0` (resident) | `—` | `—` | `—` | `—` | `—` | `—` | `0` | Pending |
| `cuda-80gb` (A100 / H100 80 GB) | `Qwen/Qwen2.5-VL-7B-Instruct-FP8` + `BAAI/bge-m3` | `_TBD_` | `_TBD_` | `0` (resident) | `_TBD_` | `_TBD_` | `_TBD_` | `_TBD_` | `_TBD_` | `_TBD_` | `0` | Pending |

---

## 4. Verification Sign-Off Ledger

```text
Date:           YYYY-MM-DD
Operator:       <name>
Host / OS:      <Windows 11 / Ubuntu 24.04>
GPU / Driver:   <RTX 4060 8GB / L40S 48GB / H100 80GB | Driver X.Y>
Profile:        <cuda-8gb | cuda-48gb | cuda-80gb>
Commit / Tag:   v3.0.0
Egress Proof:   GET /api/network/status -> external_calls == 0
Compliance:     GET /api/compliance/report -> audit_chain_valid == true
```
