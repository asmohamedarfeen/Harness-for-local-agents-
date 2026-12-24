# LocalCodex Frontend Workbench (Offline-First React + Vite + TS + Tailwind)

> **Sovereignty Rule:** **Zero** external CDN scripts, **zero** Google Fonts, **zero** third-party telemetry. Every font, icon, and npm package must be bundled locally for air-gapped operation on `127.0.0.1` / on-prem LAN.

---

## 1. Directory Layout (`ARCHITECTURE.md` Section 15)

```text
frontend/
├── README.md
└── src/
    ├── components/   # Chat stream, DiffViewer, ApprovalCard, EgressMonitor badge, ArtifactPreview
    ├── pages/        # WorkbenchPage, KnowledgeBasePage, AuditPage, AdminModelsPage
    ├── layouts/      # SovereignShell (Sidebar + Main Canvas + Zero-Egress Proof Header)
    ├── hooks/        # useAgentStream, usePermissions, useEgressStatus
    ├── services/     # REST + WebSocket clients ONLY (env-configured base URL; no business logic)
    ├── store/        # Session, active task, effort/model badge, and artifact state
    ├── routes/       # Role-gated routes (admin | engineer | reviewer)
    └── utils/        # Pure formatting, SHA-256 display, and stream-json helpers
```

---

## 2. Offline / Air-Gapped Setup Guide (Milestone M3)

1. **Bundle Dependencies Before Air-Gap:**
   - Pre-populate an offline npm tarball cache / Verdaccio mirror or commit `package-lock.json` alongside a local `.npm-offline-cache/` bundle.
   - Install strictly offline inside air-gapped environments:
     ```bash
     npm ci --offline --cache .npm-offline-cache
     ```
2. **Self-Hosted Fonts & Icons (No External Requests):**
   - Bundle **Liberation** / **Noto Sans** / **JetBrains Mono** `.woff2` files under `frontend/public/fonts/` and declare `@font-face` locally in Tailwind CSS.
   - Bundle icons via local `lucide-react` package (never `<link>` or `<script>` pointing outside `localhost`).
3. **Loopback Proxy & Environment Configuration:**
   - Configure Vite dev proxy and Nginx production upstream to point exclusively to the local FastAPI daemon (`http://127.0.0.1:8000` or internal Docker service `http://backend:8000`).
   - Example `.env.local` (never commit secrets):
     ```ini
     VITE_API_BASE_URL=/api
     VITE_WS_BASE_URL=/ws
     ```
4. **Verification Gate:**
   - Run `npm run build` and inspect `dist/` to confirm zero external network URLs or CDN references.
   - Run Jest (`testing/frontend/unit/`, `testing/frontend/integration/`) and Playwright (`testing/frontend/e2e/`) with **Wi-Fi disabled** and verify the **Live Zero-Egress Badge** reports `external_calls: 0`.
