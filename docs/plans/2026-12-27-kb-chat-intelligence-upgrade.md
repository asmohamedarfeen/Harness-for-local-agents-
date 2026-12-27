# Implementation Plan: Upgrading LocalCodex KB Chat from Keyword-Matching to Corpus-Aware Reasoning

**Date:** 2026-12-27  
**Companion Audit:** [`docs/KB_CHAT_INTELLIGENCE_AUDIT.md`](../KB_CHAT_INTELLIGENCE_AUDIT.md)  
**Goal:** Make KB-grounded chat in LocalCodex **actually think over the entire Knowledge Base** — understanding the full corpus inventory/folders/categories, filtering stopwords & deduplicating hits, enabling real `<think>` reasoning on `qwen3.5:9b`, giving clear synthesis instructions + larger context budget, exposing `kb.overview` / `kb.list_docs` tools, and distinguishing *retrieved hits* from *cited sources* in the UI.

**Non-Goals:**
- No external API calls / zero-egress strictly preserved.
- No destructive wipe or required re-ingestion of the user's 125-doc `data/localcodex.db` (all metadata/overview/dedup improvements work **immediately** on the existing DB!).
- No schema-breaking SQLite migrations.

---

## Stage 1 — RAG Backend Intelligence (`backend/rag/`)
**Owner:** Subagent A (`medium` effort)  
**Files:** `backend/rag/store.py`, `backend/rag/service.py`, `testing/backend/unit/test_rag_intelligence.py`

1. **Stopword Filtering & Tighter FTS5 Queries** (`store.py`, `service.py`)
   - Add a comprehensive English + meta-question stopword set (`"the"`, `"in"`, `"is"`, `"or"`, `"are"`, `"it"`, `"what"`, `"your"`, `"this"`, `"that"`, `"about"`, `"like"`, `"generally"`, `"just"`, `"details"`, `"document"`, `"documents"`, `"kb"`, `"knowledge"`, `"base"`, etc.).
   - Strip stopwords and trailing punctuation in `_sanitize_fts5_query` and `bm25_scores`. If every token is a stopword (meta-query!), return empty FTS hits cleanly instead of matching 72% of the DB.
   - Support `min_score` / relevance floor cleanly.
2. **Content Deduplication & Per-Document Diversity** (`service.py`)
   - In `hybrid_search`, normalize chunk content (whitespace-collapsed fingerprint / SHA prefix) and drop exact duplicate boilerplate chunks across policies so unique documents surface.
   - Add per-document diversity cap (`max_per_doc=2` by default when `top_k >= 6`) so a single document cannot monopolize the entire context window.
   - Include `source_path` and `doc_type` in `_build_hit()` so the LLM sees the real folder hierarchy (e.g., `OPG Power Generation/Marine/Import/...`).
3. **New `kb_overview` Action (Full Corpus Manifest)** (`store.py`, `service.py`)
   - Compute a compact, structured overview **live from SQLite** (zero migration needed!):
     - `total_documents`, `total_chunks`, `departments`, `doc_types`, `classifications`
     - `folder_groups`: grouped by relative folder taxonomy derived from `source_path` (common prefix stripped so it shows `OPG Power Generation / Vehicle - Trucks / 2026-27 (40 docs)`, `GMC Policy (12 docs)`, `Fire - Port Stock - Coal (13 docs)`, `Marine (9 docs)`, `GPA Policy (7 docs)`, `IAR (6 docs)`, `WC Policy (3 docs)`, `Legal Dispute (2 docs)`, etc.) with sample filenames per group!
     - `sample_titles`: compact list of representative filenames.
   - Also expose `list_docs` with compact `folder` field so Agent mode can inspect specific folders/docs.
4. **Fix `chunk_document` `max_chars` Oversize Splitting** (`service.py`)
   - Hard-split single blocks exceeding `max_chars` on sentence/whitespace boundaries so future ingestions never create 11,491-char chunks truncated during embedding.
5. **Unit Tests:** `testing/backend/unit/test_rag_intelligence.py` testing stopword stripping, duplicate removal, per-doc diversity, `kb_overview` folder grouping, and `chunk_document` oversize splitting.

---

## Stage 2 — Rust Daemon: Corpus-Aware Prompting, Real `<think>` Reasoning & KB Tools (`rust_daemon/`)
**Owner:** Subagent B (`medium` effort)  
**Files:** `rust_daemon/crates/lc-server/src/routes.rs`, `rust_daemon/crates/lc-server/src/agent.rs`, `config/profiles/metal-24gb.yaml`

1. **Enable Real Thinking on `qwen3.5:9b`**
   - Set `think: true` on `planner` (and keep `think: false` on `fast` `qwen3.5:4b`) in `config/profiles/metal-24gb.yaml`.
   - Update `handle_stream_chat` (`routes.rs`) to support optional `think` override in request body, defaulting to `plan.think.unwrap_or(false)`.
   - Parse Ollama's NDJSON `"thinking"` field in `routes.rs` streaming loop (wrap streamed thinking deltas into `<think>...</think>` or emit `thinking_delta` cleanly — wrapping with `<think>...</think>` works **immediately** with the frontend's existing `splitThinkingContent()` parser with zero breakage!).
   - In `agent.rs`, parse `"thinking"` from `/api/chat` JSON if present and include it in trace/thinking events.
2. **Always Inject a Compact `[KB_OVERVIEW]` Manifest + Smart Grounding System Prompt**
   - When `use_kb` is ON in Direct Chat (`routes.rs`):
     - Call `rag` action `kb_overview` (fast SQLite read, ~5 ms) to get the live inventory of documents, chunks, and folder categories.
     - Detect whether the user query is a **corpus/meta question** (e.g., *"what is in your kb"*, *"what documents"*, *"summarize"*, *"overview"*, *"how many"*, *"categories"*, *"what is it about"*, *"acknowledge"*) and if so, request higher `top_k=12` (with diversity + dedup) and lead prominently with `[KB_OVERVIEW]`.
     - Otherwise request `top_k=10` (up from `6`).
     - Raise `[KB_CONTEXT]` character budget from `6,000` to `18,000` chars (~4,500 tokens — still under 20% of the `24,576` `num_ctx`!).
     - Replace the bare `[KB_CONTEXT]` dump with a sharp, enterprise **KB Grounding System Prompt** instructing the model to:
       1. Read `[KB_OVERVIEW]` first to understand the *entire* Knowledge Base before answering.
       2. Synthesize across **all** relevant folder categories and retrieved passages — never generalize the whole KB from 1–2 snippets.
       3. When the user asks for a concise/one-word characterization of the KB, answer with the actual domain description (e.g., *"Insurance."*) rather than replying *"Acknowledged."*
       4. Cite specific document filenames/pages when stating facts; distinguish clearly between *overview* and *excerpts*.
       5. Never invent document contents that are not in the overview or excerpts; say clearly if a specific policy wasn't retrieved.
   - Include `source_path` / folder in each `[KB_CONTEXT]` chunk header.
3. **Add `kb.overview` and `kb.list_docs` Tools to Agent Mode (`agent.rs`)**
   - Expose `kb.overview` (`rag.kb_overview`) and `kb.list_docs` (`rag.list_docs`) alongside `kb.search` and `kb.get_doc` in `AGENT_SYSTEM_PROMPT` and `build_ollama_tools_json`.

---

## Stage 3 — Frontend Trace & Grounding UX Hygiene (`frontend/`)
**Owner:** Subagent C (`medium` effort)  
**Files:** `frontend/src/pages/WorkbenchPage.tsx`, `frontend/src/components/RunTracePanel.tsx`

1. **Fix Conflated "Retrieved Hits" vs "Cited Sources"**
   - Rename raw hits under the assistant message from ambiguous green-dot "citations" to accurately reflect provenance:
     - Check whether each hit's filename (or stem/key token) is actually mentioned in `turn.content` (`cited`).
     - Show **cited** hits first with a green dot, and collapse/label unreferenced hits under a muted `"Retrieved (N)"` label (or `"N KB excerpts retrieved"` chip toggle) so `"Acknowledged."` never displays 6 fake green citations!
2. **Better Direct Chat + KB Trace Label**
   - In `RunTracePanel.tsx`, when `!trace.agentMode && trace.kbCitations.length > 0`, show `"Pre-flight KB overview + hybrid retrieval (full tool loop in Agent mode)."` instead of misleading `"Direct chat (tools run in Agent mode)."`.
   - Show `"Thinking disabled or not emitted for this turn."` instead of `"No <think> trace emitted by model."`.
3. **Fix Stale `kb_department` Payload Bug**
   - In `WorkbenchPage.tsx`, only include `kb_department` in the JSON payload when `useKb === true`.

---

## Stage 4 — Integrated Verification & Real User Testing via BrowserOS neo
1. Run `python3 -m pytest testing/backend/unit/test_rag_intelligence.py testing/backend/unit/test_rag_ingest.py testing/backend/unit/test_ocr_rag.py -v`.
2. Rebuild & restart `lc-server` (`cargo build -p lc-server`) with `LC_DEV_AUTH=1`; verify `tsc --noEmit && npm run build`.
3. Open `http://localhost:3000` in **BrowserOS neo**, log in as `admin`, and test the **exact** user journey from the screenshot + harder multi-document reasoning questions:
   - **Q1:** *"What are the details in your KB? Generally, just acknowledge it in one word."* → Expect a real domain answer (e.g., `"Insurance."`), **NOT** `"Acknowledged."`, plus `<think>` trace!
   - **Q2:** *"What are the documents in your KB? What is it about? Is it like an SOP document, or what is it about?"* → Expect it to accurately describe **125 insurance & legal documents** across **Marine, Fire / Port Stock Coal, GMC, GPA, Vehicle/Trucks (40), IAR, WC, Jewellers Block, EAR, and Legal Disputes** — NOT SOPs and NOT just `"Family Shield"`!
   - **Q3:** *"How many truck/vehicle policies are in the KB, and do we have any legal dispute documents? Name them."* → Expect accurate counts & real filenames!
4. Capture Neo screenshots as proof that both the answer intelligence and UI trace/citations are fixed.
