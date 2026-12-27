# Audit Report & Plan: Deep KB Research Pipeline & Exact Policy Analytics

**Date:** 2026-12-27  
**Audited Outputs:**
- Screenshot: `Screenshot 2026-12-27 at 6.52.20 PM.heic`
- Generated file: `/Users/asmohamedarfeen/Desktop/sovereign-demo-test/policies-visual/insurance-policies-dashboard.html` (21 KB, 661 lines)
- Real KB source folder: `/Users/asmohamedarfeen/Downloads/Policy Document 1` (129 total files: **125 PDFs** indexed, **4 `.zip` archives** silently skipped)
- Live DB: `data/localcodex.db` (**125 docs**, **2,035 chunks**, **2,035 embedded**)

---

## Part 1 — Every Flaw Found in the Generated Dashboard

| # | Field / Element | Hallucinated HTML Output | Actual Ground Truth (`data/localcodex.db` + real folder) |
| :--- | :--- | :--- | :--- |
| **1** | **Total Policies** | `40` / `40+` | **123 insurance policies + 2 legal disputes = 125 PDFs** (+ 4 skipped `.zip`s in `GMC Policy/2025 26/`) |
| **2** | **Fire Insurance** | `40+` | **13** (`Ennore Port: 7`, `Paradip Port: 6`) + root fire docs |
| **3** | **Marine Insurance** | `20+` | **9** (`Domestic: 5`, `Import: 4`) + root marine docs |
| **4** | **GPA Policy** | **"General Power of Attorney policies"** *(severe hallucination!)* | **Group Personal Accident** (7 docs in `OPG/GPA Policy` + root GPA docs) |
| **5** | **GMC Policy** | `15+` | **12** (`2023 24: 8`, `2024 25: 4`) + **4 skipped `.zip` archives in `2025 26/`** (`GITA ESC.zip`, `GITA Parents.zip`, `OPG ESC.zip`, `OPG Parents.zip`) |
| **6** | **Workmen's Compensation** | `5+` | **3** in `OPG/WC Policy` (+ root WC docs) |
| **7** | **IAR (Industrial All Risks)** | **Completely missing** | **6** docs |
| **8** | **Root / Top-Level Docs** | **Completely missing** | **33** docs (Jewellers Block, EAR, CAR, PI Hospital, Motor, Health, Fire, Marine) |
| **9** | **Category Sum Consistency** | `40+20+40+10+15+5 = 130+` (contradicts `125`!) | Must sum strictly to **125** |
| **10** | **SVG Donut Chart** | Single arc `stroke-dasharray: 40 462`, **no `stroke` color attribute** (invisible!) | Real multi-segment interactive SVG chart matching exact category counts |
| **11** | **Offline Zero-Egress** | `<link href="https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0/css/all.min.css">` | **Violates zero-egress air-gapped sovereignty** — breaks offline |
| **12** | **Research Depth** | Only 2 tool calls: **`fs.list` (1 ms), `fs.write` (5 ms)** — **0 KB tool calls!** | Zero policy numbers, zero insurers, zero dates, zero sum insured, zero vehicle regs, zero searchable table |

---

## Part 2 — Root Causes in Our Process Pipeline

1. **Agent Mode ignores `use_kb` completely (`rust_daemon/crates/lc-server/src/agent.rs`):**
   - `handle_agent_run` never reads `use_kb` / `kb_department`, never pre-injects `[KB_OVERVIEW]`, and never reminds the model to research the KB before calling `fs.write`.
   - Even when both **`Agent` AND `KB` toggles are ON**, Agent Mode acted blind — calling only `fs.list` and `fs.write`!
2. **No deterministic corpus-wide analytics engine (`backend/rag/`):**
   - An LLM cannot accurately scan 125 PDFs (2,035 chunks = ~3.8 MB) inside a single 24k context window without a **Python analytics tool** that deterministically reads every document, extracts structured metadata (`policy_number`, `insurer`, `period`, `vehicle_reg`, `category`, `folder`, `chunk_count`, `bytes`), and computes exact counts summing to `total_documents`.
3. **No anti-hallucination / zero-CDN rule in `AGENT_SYSTEM_PROMPT`:**
   - Nothing stops the model from writing `40+` / `20+` guesses or inserting `cdnjs.cloudflare.com` CDN links into generated HTML files.
4. **4 real `.zip` archives silently skipped (`GMC Policy/2025 26/`):**
   - `ingest_queue.py` ignores `.zip` without reporting them, hiding 2025–26 GMC policy PDFs, E-cards, and Excel annexures.

---

## Part 3 — Stage-by-Stage Execution Plan

### Stage 1 — Deterministic KB Analytics Engine (`backend/rag/analytics.py` + `service.py` + tests)
**Owner:** Subagent 1 (`medium` effort)
- Create `backend/rag/analytics.py`:
  - `analyze_knowledge_base(*, role="admin", department=None, db_path=None) -> dict[str, Any]`
  - Reads **every** RBAC-accessible document + chunk text directly from SQLite (`data/localcodex.db`).
  - Deterministically classifies every document into its **exact** domain category (using folder path + filename + text signals — e.g., correctly identifying `GPA` = **Group Personal Accident**, `GMC` = **Group Medical Coverage**, `IAR` = **Industrial All Risks**, `WC` = **Workmen's Compensation**, `EAR`/`CAR`, `Jewellers Block`, `Marine`, `Fire / Port Stock Coal`, `Vehicle / Commercial Trucks`, `Legal Dispute`, etc.).
  - Extracts structured metadata per doc via regex/heuristics over real document text: `insurer`, `policy_number`, `period`, `sum_insured`, `vehicle_reg`, `chunk_count`, `char_count`, `folder`, `filename`, `category`, `ext`.
  - Computes exact totals that **strictly sum to `total_documents`**: `by_category`, `by_folder`, `by_insurer`, `by_financial_year`, `documents` (complete 125-row catalog!).
- Wire `action == "kb_analytics"` into `backend/rag/service.py`.
- Add unit tests in `testing/backend/unit/test_rag_analytics.py`.

### Stage 2 — Agent Mode KB Grounding, `kb.analytics` Tool & Offline/Accuracy Guardrails
**Owner:** Subagent 2 (`medium` effort)
- In `rust_daemon/crates/lc-server/src/agent.rs`:
  - Expose **`kb.analytics`** (`rag.kb_analytics`) tool alongside `kb.overview`, `kb.list_docs`, `kb.search`, `kb.get_doc`.
  - Read `use_kb` and `kb_department` from `POST /api/agent/run` request body!
  - When `use_kb` is `true` (default `true` when omitted? — follow explicit boolean from request, defaulting `false` for backward compat), **pre-inject compact `[KB_OVERVIEW]`** so Agent Mode always knows the real corpus counts before turn 1.
  - Strengthen `AGENT_SYSTEM_PROMPT` with hard **Research & Sovereignty Rules**:
    1. When asked to analyze, report on, or visualize the Knowledge Base, **ALWAYS call `kb.analytics` (and `kb.overview` / `kb.search` for deep excerpts) BEFORE calling `fs.write`**.
    2. **NEVER invent approximate counts** (`40+`, `20+`, `15+`) — use ONLY exact numbers returned by `kb.analytics` / `kb.overview` / `kb.list_docs`.
    3. **GPA means Group Personal Accident** (never guess acronyms without reading the document!).
    4. **Zero external CDNs:** Generated HTML/CSS/JS files must be **100% self-contained offline** (NO `cdnjs.cloudflare.com`, Google Fonts, FontAwesome CDN, or external scripts — use inline SVG icons & CSS!).

### Stage 3 — Regenerate a Real, Exact, Zero-CDN, Researched Interactive Dashboard
**Owner:** Parent agent (integrating live `kb_analytics` output directly into `/Users/asmohamedarfeen/Desktop/sovereign-demo-test/policies-visual/insurance-policies-dashboard.html`)
- Replace the hallucinated 21 KB file with a **100% offline, zero-CDN, data-verified interactive HTML dashboard** powered by the exact JSON from `kb_analytics` across **all 125 real documents**:
  - Exact KPI cards (`125` PDFs, `2,035` chunks, `12` folders, exact insurer count, `2` legal disputes, plus explicit note of `4` unindexed `.zip` archives in `GMC Policy/2025 26/`).
  - Real interactive multi-segment SVG donut chart + horizontal bar breakdown summing strictly to **125**.
  - Category breakdown cards with accurate labels (`GPA = Group Personal Accident`, `IAR = Industrial All Risks`, `GMC = Group Medical Coverage`, `WC = Workmen's Compensation`, etc.) & expandable docs.
  - Full **searchable, filterable 125-document policy ledger table** (filter by category, folder, insurer, search query) showing real `filename`, `folder`, `category`, `insurer`, `policy_number`, `period`, `vehicle_reg`, `chunks`!
  - Dedicated **Legal Disputes** section with real filenames and verified excerpt citations (`OPG - SLP Petition (30.07.2024).pdf` & `1.A.CC 195 -2012 -Synopsis OPGPG.pdf`).
  - Zero external requests (verified with grep for `http://` / `https://` in the HTML).

### Stage 4 — Verify & Restart Live Daemon
- Run `python3 -m pytest testing/backend/unit/test_rag_analytics.py testing/backend/unit/test_rag_intelligence.py testing/backend/unit/test_rag_ingest.py -v`
- Run `cd rust_daemon && cargo check --package lc-server && cargo test --package lc-server --lib --quiet`
- Rebuild & restart `lc-server` (`LC_DEV_AUTH=1`) and verify `/api/health`.
