# Plan: Crisp Minimal Light UI & Professional Sandbox (`v2.2.0`)

- **Date:** 2026-12-25
- **Branch:** `feature/ui-minimal-e2e` (base/rollback: `feature/ui-overhaul` at `c844e12`; `main` at `ee8f1de`)
- **Version Bump:** `2.1.0` → `2.2.0` (`minor`)

## Goal & Non-Goals
- **Goal:** Strip all extra/decorative filler content across every screen E2E and rebuild `SandboxPage` as a crisp, professional IDE workbench in a neutral **Crisp Minimal Light** palette (Linear / Vercel style: `#fafafa` / `#ffffff` / `#e4e4e7` / `#09090b`).
- **Non-Goals:** No backend or Rust API changes, no new npm packages, no external URLs/CDNs/fonts, no loss of any existing worker/API action or reviewer read-only guard.

## Locked Decisions
1. **Sandbox UI:** Clean IDE-style toolbar + line-numbered editor + docked output pane; compact `.docx`/`.xlsx`/`.pptx` forms with direct SHA-256 download bar (zero mock previews).
2. **Palette:** Crisp Minimal Light (`#fafafa` canvas, `#ffffff` surface, `#f4f4f5` subtle, `#e4e4e7` border, `#09090b` ink, tight sans headings).
3. **E2E Content Trim:** Centered Login card only (no diagram/marketing panel); clean focused Workbench (no inspector drawer, starter wall, or jump strip); tight zero-fluff OCR, Knowledge, Models, and Audit pages.

## Disjoint 3-Agent Swarm (Medium Effort)
| Agent | Owned Files |
| :--- | :--- |
| Agent 1 — Tokens, Shell, Login & Palette | `frontend/index.html`, `frontend/src/styles/index.css`, `frontend/src/components/{Badge,EgressBadge,CommandPalette,MarkdownRenderer}.tsx`, `frontend/src/layouts/AppLayout.tsx`, `frontend/src/pages/LoginPage.tsx` |
| Agent 2 — Sandbox IDE & Clean Workbench | `frontend/src/pages/SandboxPage.tsx`, `frontend/src/pages/WorkbenchPage.tsx` |
| Agent 3 — Minimal OCR, RAG, Models & Audit | `frontend/src/pages/{OcrPage,KnowledgePage,ModelsPage,AuditPage}.tsx` |

## Verification & Rollback
- `npm --prefix frontend run build` (`tsc -b && vite build`)
- `python scripts/verify_no_secrets.py` & source-only `verify_no_egress.py`
- Browser visual QA across all views (`1440×900` + `390×844`)
- Rollback: `git checkout feature/ui-overhaul` (or `main`)
