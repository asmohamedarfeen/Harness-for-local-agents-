# Deployment Sizing & Power Guide: LocalCodex for a 10-Member Team (24×7)

**Date:** 2026-12-27  
**Project:** LocalCodex (Sovereign On-Premise Agentic AI Workbench)  
**Grounded In:** Actual repository profiles ([`config/profiles/metal-24gb.yaml`](../config/profiles/metal-24gb.yaml), [`cuda-24gb.yaml`](../config/profiles/cuda-24gb.yaml), [`cuda-48gb.yaml`](../config/profiles/cuda-48gb.yaml), [`cuda-80gb.yaml`](../config/profiles/cuda-80gb.yaml)) + live M4 Pro 24 GB measurements from this session (`qwen3.5:9b` @ ~50 tok/s output, `num_ctx=24,576`, `nomic-embed-text` 768-dim, `glm-ocr:q8_0`).

---

## 1. Executive Answer (TL;DR)

For **10 engineers/operators using LocalCodex 24×7** (assuming realistic **3–5 concurrent active requests** at peak, up to **10 simultaneous** during burst coding/RAG):

| Question | Short Answer |
| :--- | :--- |
| **Can one MacBook M4 Pro (24 GB) handle 10 users 24×7?** | **No for serious 24×7 team use.** It has `max_concurrency: 1` (single-stream), thermal/battery caveats, and serializes 10 users into a queue (~60–80 s wait per deep KB turn × queue depth). Great for **1 developer / demo**. |
| **Best Apple Silicon option for 10 users 24×7** | **Mac Studio M4 Max (128 GB unified memory)** or **Mac Studio M2/M3 Ultra (192 GB)** — desktop cooling, 24×7 reliable, enough memory for heavy coding models + large KV cache, **~45–110 W avg wall power** (~32–80 kWh/month). Still slower than CUDA under 5–10 concurrent requests due to memory-bandwidth / batching limits. |
| **Best CUDA Server option for 10 users 24×7 (Recommended)** | **Single 48 GB GPU (`cuda-48gb`: NVIDIA L40S / RTX 6000 Ada 48 GB)** with **vLLM + PagedAttention + prefix caching (`max_concurrency: 12`)**. Runs `Qwen3-32B-AWQ` + Vision + Fast + `bge-m3` concurrently. |
| **Maximum-Capability CUDA Server ("Best Coding Model")** | **Single 80 GB GPU (`cuda-80gb`: H100 / A100 80 GB)** for `Qwen3-32B-FP8` at 128k context (`max_concurrency: 32`), **OR Dual 80 GB (2× A100/H100 = 160 GB VRAM)** to run **70B–120B class coding/reasoning models** with long context and zero queueing. |
| **Exact Continuous Power Draw (24×7)** | **Mac Studio:** ~15–25 W idle, ~100–160 W peak (**~45–75 kWh/mo**).<br>**48 GB CUDA Server (L40S):** ~90–130 W idle, ~450–550 W peak (**~180–280 kWh/mo** realistic avg).<br>**80 GB CUDA Server (1× H100):** ~150–200 W idle, ~900–1,000 W peak (**~320–480 kWh/mo** realistic avg). |

---

## 2. Actual Workload & Concurrency Math (10-Member Team)

In a real 10-person team, **not all 10 hit "Run" in the exact same millisecond**, but peak bursts happen constantly:

- **Typical active concurrency:** **2–4 simultaneous requests**
- **Peak burst concurrency:** **6–10 simultaneous requests** (e.g., standup/review/incident)
- **Context per request:**
  - Direct KB chat: `~3,300–6,000` tokens (measured live today: `3,381 / 24,576 tok`)
  - Agentic coding / multi-file refactor: `12,000–32,768` tokens
  - Large policy/legal PDF analysis: `16,000–65,536` tokens
- **Additional background services (always resident):**
  - `lc-server` (Rust daemon): `< 1 CPU core`, `< 200 MB RAM`
  - SQLite FTS5 + float32 vectors (2,000–50,000 chunks): `< 2 GB RAM`, fast SSD I/O
  - Embedder (`nomic-embed-text` 0.4 GB or `BAAI/bge-m3` 0.6 GB)
  - OCR (`glm-ocr:q8_0` 1.8 GB or `Qwen2.5-VL-7B` ~6 GB on CUDA)
  - Sandbox containers (`--network none` Python/Node checks): `4–8 CPU cores`, `8–16 GB RAM`

### Why Concurrency Determines Hardware
| Stack | Backend | `max_concurrency` | Continuous Batching? | What happens when 5 users send a prompt at once? |
| :--- | :--- | :---: | :---: | :--- |
| `metal-24gb` (MacBook M4 Pro) | Ollama | `1` | Limited | **Users wait in line.** If each thinking turn takes 45–65 s, user #5 waits **~4 minutes**. |
| Mac Studio M4 Max / Ultra (128–192 GB) | Ollama / MLX | `2–4` | Weak / Limited | Better single-user speed and big models fit, but latency rises steeply past 3–4 concurrent long prompts. |
| **`cuda-48gb` (L40S / RTX 6000 Ada)** | **vLLM V1** | **`12`** | **Yes (PagedAttention + prefix caching)** | All 5 requests run **in parallel** on the GPU with shared KV-cache prefix reuse. |
| **`cuda-80gb` (A100 / H100 80 GB)** | **vLLM V1** | **`32`** | **Yes (PagedAttention + FP8)** | All 10 users run **simultaneously** with huge headroom for 64k–128k context. |

---

## 3. MacBook / Apple Silicon Requirements (10 Users, 24×7)

> **Important:** A *laptop* MacBook (M4 Pro / M4 Max) is **not designed for 24×7 headless server operation** (battery degradation, lid/sleep handling, weaker sustained cooling). For 24×7 Apple Silicon, use a **Mac Studio** (same silicon, proper desktop PSU & cooling).

| Tier | Machine | Memory | Repo Profile / Models | Realistic 10-User Rating | Typical Power (Wall) | Monthly Power (24×7) |
| :--- | :--- | :---: | :--- | :--- | :---: | :---: |
| **Current / Dev** | MacBook Pro M4 Pro | 24 GB | `metal-24gb`: `qwen3.5:9b` (7.6 GB) + `glm-ocr` (1.8 GB) + `nomic-embed` (0.4 GB) | ❌ 1 user only (`max_concurrency: 1`) | 8–12 W idle / 45–65 W load | ~15–25 kWh |
| **Minimum Mac Team** | Mac Studio M4 Max | 64 GB | `qwen3.5:9b` or `gemma4:26b` (16 GB) + OCR + embedder | ⚠️ 3–4 light users OK; queues at peak | 15–20 W idle / 85–120 W load | ~30–45 kWh |
| **Recommended Mac** | Mac Studio M4 Max | **128 GB** | 32B-class coder/planner (4-bit/8-bit, ~20–35 GB) + Vision + OCR + embedder + generous KV cache | ✅ Solid for 10 users at moderate concurrency (2–4 active) | 18–25 W idle / 110–145 W load | ~40–60 kWh |
| **Max Apple Silicon** | Mac Studio M2/M3 Ultra | **192–512 GB** | Heavy 70B–120B+ quantized coding models + parallel KV cache | ✅ Best **silent/low-power** 10-user box; still trails H100/L40S on 8–10 simultaneous bursts | 25–40 W idle / 150–250 W load | ~55–95 kWh |

### Pros & Cons of Apple Silicon for 10 Users
- **Pros:** Tiny electricity bill (~5× less power than CUDA server), whisper-quiet, no special rack/240V power needed, massive unified memory per dollar.
- **Cons:** Much slower **prompt prefill** on huge RAG contexts (15k–64k tokens) and weaker multi-user continuous batching than **vLLM on NVIDIA CUDA**. For a 10-person team doing heavy **simultaneous** coding + RAG 24×7, **CUDA + vLLM wins decisively**.

---

## 4. NVIDIA CUDA Server Requirements (Recommended for 24×7 Team)

Directly mapped to the repo's production vLLM profiles:

| Tier | GPU Setup | System Specs (Recommended) | Models (from repo profiles) | Concurrency | Best For |
| :--- | :--- | :--- | :--- | :---: | :--- |
| **Minimum Team** | **1× RTX 4090 / L4 / A5000 (24 GB)** (`cuda-24gb`) | 16-core CPU, 64 GB DDR5 RAM, 1 TB NVMe SSD, 850 W PSU | `Qwen3-14B-AWQ` / `Qwen2.5-Coder-14B-AWQ` (9.5 GB) + `Qwen2.5-VL-7B-AWQ` (6 GB) + `bge-m3` | `2` (`single_active_heavy`) | Small team (**3–5 active**), budget pilot. Cannot keep planner + coder + vision hot together without swapping. |
| **Sweet Spot (Recommended)** | **1× NVIDIA L40S or RTX 6000 Ada (48 GB)** (`cuda-48gb`) | 24–32 core CPU (EPYC/Xeon), **128 GB ECC RAM**, 2× 2 TB NVMe SSD (RAID-1), 1000–1200 W PSU, 2.5G/10G LAN | **`Qwen3-32B-AWQ`** (64k ctx, planner + coder) + `Qwen2.5-VL-7B-AWQ` (32k ctx) + `Qwen2.5-7B-AWQ` (fast) + `bge-m3` (1024-dim) — **all resident concurrently** | **`12`** (`concurrent_resident`) | **Ideal 10-member 24×7 production server.** Zero model swapping, fast coding + deep RAG + OCR all at once. |
| **High Capability** | **1× NVIDIA A100 / H100 (80 GB)** (`cuda-80gb`) | 32–48 core CPU, **192–256 GB ECC RAM**, 2× 4 TB NVMe SSD (RAID-1), 1200–1600 W PSU, 10G LAN | **`Qwen3-32B-FP8`** (128k ctx, planner + coder) + `Qwen2.5-VL-7B-FP8` (64k ctx) + `Qwen2.5-7B-FP8` + `bge-m3` | **`32`** (`concurrent_resident`) | **Best single-GPU speed & context.** Effortlessly serves all 10 users simultaneously with 128k context. |
| **Maximum Coding Model Tier** | **2× H100 / A100 80 GB (160 GB VRAM, NVLink)** | 48–64 core CPU, **256–512 GB ECC RAM**, 2× 4 TB NVMe SSD, redundant 2000 W+ PSUs, UPS + rack cooling | Tensor-parallel **70B–120B+ class** coding/reasoning models (FP8/AWQ) at 64k–128k ctx + dedicated Vision/OCR & Embedder | **`32–64+`** | **Absolute maximum on-premise coding intelligence** with zero compromises, fast prefill, and HA headroom. |

### Why 48 GB (`L40S` / `RTX 6000 Ada`) Is the Practical Sweet Spot
- **All 4 roles stay loaded simultaneously** (`concurrent_resident` — zero swap latency).
- **12× concurrency** covers a 10-person team with headroom.
- **FP8 / AWQ 32B coding & reasoning quality** is dramatically stronger than 9B on multi-file refactors, SQL/Rust/Python debugging, and complex cross-document synthesis.
- **Standard office/rack power** (no dual-H100 thermal/electrical overhaul required).

---

## 5. Exact 24×7 Electrical Power Calculation (Wall Power)

Formula:  
`Monthly kWh = (Average System Wall Watts × 730 hours/month) / 1,000`

Assumes a realistic **24×7 office workload profile**:
- **~8–10 hrs/day** moderate-to-heavy active usage (40–70% GPU/SoC load)
- **~14–16 hrs/day** nights/weekends mostly idle (background KB indexing, health checks, keep-alive models)
- **Blended average load:** ~35%–50% of peak power (PSU efficiency ~88–92% included)

| Server Configuration | Idle Wall Power | Peak Wall Power | Blended 24×7 Avg Power | Monthly Energy (kWh/mo) | Est. India Cost (@ ₹8–₹12/kWh) | Est. US Cost (@ $0.12–$0.18/kWh) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **MacBook M4 Pro (24 GB)** *(1 user dev)* | ~8 W | ~65 W | ~22 W | **~16 kWh** | ₹128–₹192 | $1.92–$2.88 |
| **Mac Studio M4 Max (128 GB)** | ~20 W | ~145 W | ~65 W | **~47 kWh** | ₹376–₹564 | $5.64–$8.46 |
| **Mac Studio Ultra (192 GB)** | ~30 W | ~240 W | ~100 W | **~73 kWh** | ₹584–₹876 | $8.76–$13.14 |
| **1× RTX 4090 / A5000 (24 GB)** | ~75 W | ~520 W | ~230 W | **~168 kWh** | ₹1,344–₹2,016 | $20.16–$30.24 |
| **1× L40S / RTX 6000 Ada (48 GB)** ⭐ | ~110 W | ~500 W | **~260 W** | **~190 kWh** | **₹1,520–₹2,280** | **$22.80–$34.20** |
| **1× A100 / H100 (80 GB)** | ~170 W | ~950 W | **~460 W** | **~336 kWh** | **₹2,688–₹4,032** | **$40.32–$60.48** |
| **2× H100 (160 GB, NVLink)** *(max)* | ~300 W | ~1,850 W | **~850 W** | **~621 kWh** | **₹4,968–₹7,452** | **$74.52–$111.78** |

> **Worst-case 100% continuous 24×7 saturation** (if all 10 users hammered it non-stop every second of the month — rare): multiply **Peak Wall Power × 0.73**. For example, `1× L40S` max ceiling = **365 kWh/mo**; `1× H100` max ceiling = **694 kWh/mo**.
>
> **Cooling overhead (server room):** Add **~20–35%** extra electricity for AC/cooling if placing a 500–1,850 W CUDA server in a dedicated closet/rack.

---

## 6. Side-by-Side Recommendation for Your 10-Person Company

| Priority | Recommended Build | Why |
| :--- | :--- | :--- |
| **Best Overall (Price / Performance / Concurrency)** | **1× NVIDIA L40S 48 GB (`cuda-48gb`)** + 24-core CPU + 128 GB ECC RAM + 2× 2 TB NVMe RAID-1 + 1500 VA UPS | Matches repo's exact `cuda-48gb` profile; runs `Qwen3-32B-AWQ` + Vision + Fast + `bge-m3` concurrently; `max_concurrency: 12`; ~190 kWh/mo. |
| **Best "No-Compromise" Coding & 128k Context** | **1× H100 80 GB (`cuda-80gb`)** (or **2× H100 80 GB** for 70B–120B+ models) | Matches repo's `cuda-80gb` profile; `max_concurrency: 32`; instant prompt prefill on huge repos & legal PDFs. |
| **Quiet / Low-Power Office Deployment (No Rack)** | **Mac Studio M4 Max (128 GB)** | ~47 kWh/mo (~4× lower power than L40S), silent, fits on a desk. Accept slightly slower queueing if >4 users run heavy prompts at the exact same moment. |

---

## 7. Non-GPU Requirements Checklist (24×7 Reliability)
1. **Storage:** Mirror OS + `data/localcodex.db` + audit ledger on **2× NVMe SSDs (RAID-1)** — 2 TB min (4 TB if storing large OCR/PDF corpora).
2. **UPS / Power Protection:** Minimum **1500 VA pure sine-wave UPS** (3000 VA for dual-GPU) so SQLite/audit writes and active jobs never corrupt on power flickers.
3. **Network:** **Hardwired Gigabit / 2.5G / 10G LAN** — strictly zero-egress firewall rule blocking outbound WAN from the inference host.
4. **Backup:** Automated nightly encrypted local snapshot of `data/localcodex.db`, `data/audit/audit.jsonl`, `data/auth/`, and `config/`.
5. **GPU Note on `cuda-48gb` vs `cuda-24gb`:** Only **`cuda-48gb`** and **`cuda-80gb`** use `swap_policy: concurrent_resident` in this repo — that is the single biggest difference in perceived responsiveness for a 10-person team.
