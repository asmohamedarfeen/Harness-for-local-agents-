# Implementation Plan: Stage 5 (Offline React Web UI Workbench — `frontend/`)

> **Date:** 2026-12-25 · **Target Branch:** `feat/stage-5-web-ui` (off `feat/stage-4-python-workers` / `v0.5.0`)  
> **Version Target:** `0.5.0` → `0.6.0` *(minor milestone: full offline browser workbench + live Zero-Egress Proof badge)*  
> **Roadmap Ref:** [docs/stages.md](../stages.md) · [PRD.md](../../PRD.md) · [contracts/events/stream_event.schema.json](../../contracts/events/stream_event.schema.json)  
> **Hard Constraint:** **ZERO external CDNs, ZERO Google Fonts, ZERO analytics/telemetry.** Every asset, icon, and style is locally bundled!

---

## 1. Goal & Non-Goals

### Goal
Build the clean, responsive, judge-ready **offline Web UI Workbench** under `frontend/` consuming **exclusively `lc-server`** (`/api/*`, SSE `/api/tasks/{id}/events`, `POST /api/workers/run`) using an environment-configured base URL (`VITE_API_BASE_URL`, defaulting to `http://127.0.0.1:8080`).

### Non-Goals
- **No** external CDN scripts, Google Fonts, or icon CDNs.
- **No** direct browser-to-Ollama or browser-to-Python calls.
- **No** multi-GPU vLLM load balancer dashboard yet (**Stage 6**).

---

## 2. Core Pages & Components

```text
frontend/
├── index.html                  # Offline shell (zero external URLs)
├── package.json
├── vite.config.ts              # Local proxy to 127.0.0.1:8080
├── tsconfig.json
└── src/
    ├── main.tsx
    ├── App.tsx
    ├── styles/index.css        # System font stack + clean dark/light sovereign palette
    ├── services/api.ts         # Single REST + SSE client layer (env-configured base URL)
    ├── hooks/
    │   ├── useEgressStatus.ts  # Polls /api/network/status
    │   └── useAuth.ts          # Local JWT session + RBAC role state
    ├── layouts/SovereignShell.tsx   # Sidebar + Top Proof Header (Live Zero-Egress Badge + Model Chip)
    ├── components/
    │   ├── EgressBadge.tsx     # Persistent "External Calls: 0" (red alert if > 0)
    │   ├── ModelChip.tsx       # Active role / model / swap count indicator
    │   ├── ApprovalCard.tsx    # Approve / Reject pending task gate
    │   └── ArtifactCard.tsx    # Artifact path, QA badge, SHA-256 receipt
    └── pages/
        ├── LoginPage.tsx       # Local username + role selector (admin / engineer / reviewer)
        ├── WorkbenchPage.tsx   # Prompt input, image/PDF toggle, live SSE event stream, worker runner
        ├── AuditPage.tsx       # Hash-chained audit explorer + integrity badge (admin/reviewer)
        └── ModelsPage.tsx      # Active hardware profile, loaded models, swap count
```

---

## 3. Locked Implementation Choice
- **Option A — Zero-download offline ES-module UI** (pure HTML5 + CSS3 + native ES modules under `frontend/`).
  - **0 MB `node_modules`**, **0 npm downloads**, **0 build step**, **0 external URLs/CDNs/Google Fonts**.
  - Clean modular layout (`services/api.js`, `components/`, `pages/`, `styles/index.css`) so any view can migrate cleanly to React/Vite later if needed.
  - Includes a stdlib static-asset & contract test (`testing/frontend/unit/test_frontend_offline.py`).

---

## 4. Verification Plan (Stage 5 Exit Gate)
- `python3 scripts/verify_no_secrets.py && python3 scripts/verify_no_egress.py` (confirms **zero** external URLs/CDNs in `frontend/`)
- Frontend build/lint/typecheck green (`npm run build` or local check)
- All existing Rust (`61/61`) & Python (`40/40`) tests remain green
- **Wi-Fi OFF** manual browser walkthrough: login → run coding task → run planning task (observe swap) → run OCR tile worker → verify Audit hash-chain → confirm `External Calls: 0`

---

## 5. Version & Rollback Plan
- **Branch:** `feat/stage-5-web-ui` (off `v0.5.0`)
- **Version Bump:** `0.5.0` → `0.6.0`
- **Tag:** `git tag -a v0.6.0 -m "release(v0.6.0): Stage 5 offline Web UI workbench"`
- **Safe Rollback:** `git checkout v0.5.0`
