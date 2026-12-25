# Plan: Editorial Light UI Overhaul (`v2.1.0`)

- **Date:** 2026-12-25
- **Branch:** `feature/ui-overhaul` (base/rollback: `main` at `ee8f1de`)
- **Version Bump:** `2.0.0` → `2.1.0` (`minor`)

## Goal & Non-Goals
- **Goal:** Transform the LocalCodex UI into an award-caliber **Archival Instrument Paper** Editorial Light workbench — higher contrast (WCAG AA ≥ 4.5:1), expressive typographic hierarchy, tactile interactions, responsive mobile navigation, and rich pure-SVG engineering visualizations (P&ID tile canvas, VRAM budget bar, RAG score bars, interactive SHA-256 hash-chain strip, live deliverable previews).
- **Non-Goals:** No backend or Rust daemon changes, no dark mode toggle, no new npm packages, no external URLs/CDNs/fonts, no edits to `testing/frontend/unit/test_frontend_offline.py`.

## Locked Decisions
1. **Aesthetic:** Editorial Light only ("Archival Instrument Paper").
2. **Scope:** Full-app overhaul across shell, login, command palette, and all 6 workspace views.
3. **Dependencies:** Pure React 19 + Tailwind CSS v4 + custom CSS/SVG only.
4. **Branch & Versioning:** `feature/ui-overhaul`, SemVer `2.1.0`, update `CHANGELOG.md`.

## Shared Design Tokens & Contracts
- Surfaces: `--canvas #f8f7f3`, `--surface #ffffff`, `--surface-subtle #f2f0ea`, `--surface-sunken #ebe8e0`, `--border #e4e1d8`, `--border-strong #cfcbc0`.
- Inks: `--ink #141310`, `--ink-body #2d2b26`, `--ink-muted #5c5950`, `--ink-faint #6f6b61`.
- Mineral Accents: Veridian `#23533a` (`#eaf2ec`), Blueprint Cobalt `#1b5073` (`#e5f0f7`), Ochre Brass `#7a5200` (`#f8f0da`), Oxide Crimson `#8c2624` (`#f9e7e7`), Drafting Slate `#3e4c59`.
- Motion: `--ease-out: cubic-bezier(0.22, 1, 0.36, 1)`, reduced-motion safe.

## Disjoint 3-Agent Swarm (Medium Effort)
| Agent | Model / Effort | Owned Files |
| :--- | :--- | :--- |
| Agent 1 — Design System, Shell & Auth | `inherit` (medium) | `frontend/index.html`, `frontend/src/styles/index.css`, `frontend/src/components/{Icons,Badge,EgressBadge,CommandPalette,MarkdownRenderer}.tsx`, `frontend/src/layouts/AppLayout.tsx`, `frontend/src/pages/LoginPage.tsx` |
| Agent 2 — Workbench Flagship Studio | `inherit` (medium) | `frontend/src/pages/WorkbenchPage.tsx` |
| Agent 3 — Studios, RAG, Hardware & Audit | `inherit` (medium) | `frontend/src/pages/{OcrPage,SandboxPage,KnowledgePage,ModelsPage,AuditPage}.tsx` |

## Verification & Rollback
- `npm --prefix frontend run build` (`tsc -b && vite build`)
- `python scripts/verify_no_egress.py`
- `python scripts/verify_no_secrets.py`
- Browser visual check of rendered views (desktop & narrow viewport) via dev server.
- Rollback: `git checkout main` (untouched at `ee8f1de`).
