# Audit Report: Why LocalCodex KB Chat Answers Are "Dumb" (Keyword-Matching Instead of Reasoning)

**Date:** 2026-12-27  
**Audited Screenshot:** `Screenshot 2026-12-27 at 6.10.39 PM.heic`  
**Live Corpus Analyzed:** `data/localcodex.db` — **125 documents**, **2,035 chunks**, **2,035 embedded (768-dim `nomic-embed-text`)**  
**Audited Layers:** Python RAG (`backend/rag/*`), Rust Daemon (`rust_daemon/crates/lc-server/src/*`), Config (`config/profiles/metal-24gb.yaml`), Frontend (`frontend/src/*`)

---

## Executive Summary

Your diagnosis is **100% accurate**. The AI isn't "thinking over the knowledge base" because **our pipeline literally prevents it from doing so**:

1. **It is blind to what is in the KB** — There is no catalog, manifest, folder hierarchy, or doc-count summary anywhere. When asked *"What are the documents in your KB?"*, the backend runs a single keyword/vector search and hands the LLM **6 random chunks (~0.29% of the KB)**.
2. **Its search is flooded by stopwords** — `_sanitize_fts5_query` keeps `"the"`, `"in"`, `"is"`, `"or"`, `"are"`, `"it"`, `"what"`, `"your"` joined with `OR`, matching **72% of the entire database** (1,465–1,472 of 2,035 chunks).
3. **Its top hits are mostly duplicates** — 339 of 2,035 chunks are exact duplicate boilerplate text. For Query B, **5 of the top 8 hits were just 2 duplicated texts** (`Alamelu`/`Murugesan` and `BRICS`/`GITA`/`OPG GPA`).
4. **Its thinking mode is forcibly turned OFF** — `lc-server` explicitly sends `"think": false` to Ollama (`qwen3.5:9b`) on **every** request (`routes.rs:2836`, `agent.rs:1063`) and ignores Ollama's `"thinking"` stream field.
5. **It has ZERO system prompt instructions in Direct Chat** — When there are no memory facts, the entire system message sent to `qwen3.5:9b` is just raw `[KB_CONTEXT]` chunks with no instructions to synthesize, think across documents, or cite accurately.
6. **It starves the context window** — It caps `[KB_CONTEXT]` at **6,000 chars (~1,500 tokens)** despite `num_ctx = 24,576` (using only ~6% of available context).
7. **It misleads the user with fake green citations** — `WorkbenchPage.tsx` renders *all* raw retrieved hits as green-dot "citations" even when the assistant only outputs `"Acknowledged."`.

---

## Live Evidence from Your Exact Conversation

### Live `data/localcodex.db` Snapshot
| Metric | Value | Problem |
| :--- | :--- | :--- |
| `documents` | `125` (`embedded=1`) | Healthy ingestion (0 failed after previous fix) |
| `document_chunks` | `2,035` (`fts5=2,035`) | — |
| `embedding_dim` | `768` on all 2,035 chunks | Valid L2-normalized vectors (`norm=1.0000`, 0 zero/NaN) |
| `doc_type` | `{'sop': 125}` | **100% mislabeled** — insurance & legal docs tagged as `sop` |
| `department` | `{'operations': 125}` | Uniform |
| `chunk` length | avg `1,898.8` chars, max `11,491` | **`max_chars=900` is broken**; embeddings truncate at 4,000 chars |
| Duplicate chunk text | `339 / 2,035` rows (`201` groups) | No deduplication in retrieval |
| `tags_json != []` | `161 / 2,035` | SOP equipment-tag regex misses policy/insurer/entity metadata |

### What Is *Actually* Inside Your 125 Documents
- **OPG Power Generation / Vehicle - Trucks / 2026-27** — 40 files (80 chunks)
- **Root (`.`)** — 33 files (697 chunks): Marine Open/ATO, EAR, Fire, GPA, CAR/EAR Endorsements, WC, Liability, Professional Indemnity (Hospital), Jewellers Block, Personal/Family Health (`Alamelu`, `Murugesan`), Motor, IAR
- **OPG Power Generation / Fire - Port Stock - Coal** — 13 files (Ennore Port: 7, Paradip Port: 6; 238 chunks)
- **OPG Power Generation / GMC Policy** — 12 files (2023-24: 8, 2024-25: 4; 456 chunks)
- **OPG Power Generation / Marine** — 9 files (Domestic: 5, Import: 4; 116 chunks)
- **OPG Power Generation / GPA Policy** — 7 files (219 chunks)
- **OPG Power Generation / IAR** — 6 files (37 chunks)
- **OPG Power Generation / WC Policy** — 3 files (46 chunks)
- **OPG Power Generation / Legal Dispute** — 2 files (146 chunks: `1.A.CC 195 -2012 -Synopsis OPGPG.pdf`, `OPG - SLP Petition (30.07.2024).pdf`)

### What Happened on Query A
> *"What are the details in your KB? Generally, just acknowledge it in one word."*

- **FTS5 expression generated:** `"What" OR "are" OR "the" OR "details" OR "in" OR "your" OR "KB" OR "Generally" OR "just" OR "acknowledge" OR "it" OR "one" OR "word."`
- **Matched:** **1,465 / 2,035 chunks (72%)** (`the`: 1,289, `in`: 1,249, `are`: 553, `it`: 410, `details`: 400).
- **Top hits injected:** Random fragments from `Shas Jewellers`, `Sowmik Associates WC`, `Erode Fire (Ilaiyaraaja Live in Concert)`, `OPG_BLUS`, duplicate `OPG Fire`, `GITA Parental Policy`.
- **LLM thinking:** **DISABLED** (`"think": false` hardcoded at `routes.rs:2836`).
- **Result:** `"Acknowledged."` with **6 green citation chips** falsely claiming those 6 policies were cited.

### What Happened on Query B
> *"What are the documents in your KB? What is it about? Is it like an SOP document, or what is it about?"*

- **FTS5 expression generated:** `"What" OR "are" OR "the" OR "documents" OR "in" OR "your" OR "KB" OR "is" OR "it" OR "about" OR "like" OR "an" OR "SOP" OR "document" OR "or"`
- **Matched:** **1,472 / 2,035 chunks (72%)**.
- **Top hits injected:** `Alamelu Policy p4` & duplicate `Murugesan Policy p4` (*"This document provides key information about your policy..."*), plus `GPA` duplicates (`BRICS`/`GITA`/`OPG`).
- **Blind spot:** Because the model never saw a catalog of the 125 files across 9 folder categories, it wrongly generalized that the entire KB is just *"Customer Information Sheets and Policy Summaries (Family Shield and Group Personal Accident)"* — completely missing Marine, Fire, Coal Port Stock, EAR, Jewellers Block, WC, GMC, IAR, 40 Truck Motor policies, and 2 Legal Dispute files!

---

## Root Causes Ranked by Severity

| Priority | Root Cause | File & Line(s) | Impact |
| :--- | :--- | :--- | :--- |
| **P0 — CRITICAL** | **No KB Catalog / Overview / Manifest** | `backend/rag/service.py:282–566`, `backend/rag/store.py:800–813` | Model can never answer meta/corpus-wide questions ("what is in the KB?", "summarize all policies", "how many truck policies?"). |
| **P0 — CRITICAL** | **`"think": false` hardcoded + `"thinking"` stream dropped** | `routes.rs:921, 2836, 3091, 3140–3159`, `agent.rs:925, 957, 1063`, `config/profiles/metal-24gb.yaml` | `qwen3.5:9b` cannot reason before answering; UI shows `"No <think> trace emitted by model."`. |
| **P0 — CRITICAL** | **Stopword-flooded FTS5 `OR` queries + no `min_score` / rank-only RRF** | `backend/rag/store.py:599–617`, `backend/rag/service.py:139–196, 213–233, 474–565` | Matches 72% of DB on `"the"/"in"/"is"/"what"`; always returns `top_k` garbage hits even on low relevance. |
| **P1 — HIGH** | **Zero deduplication & zero per-document diversity in retrieval** | `backend/rag/service.py:546–554` | 339 duplicate boilerplate rows drown unique docs; top 8 collapses to 3–4 unique passages. |
| **P1 — HIGH** | **No system prompt / grounding instruction in Direct Chat + 6,000-char cap** | `routes.rs:1460–1549, 2933–2974, 3033–3041` | Raw `[KB_CONTEXT]` alone is sent with zero instructions; uses only ~6% of `24,576` `num_ctx`. |
| **P1 — HIGH** | **Direct Chat has no KB tools & Agent mode lacks `kb.list_docs` / `kb.overview`** | `routes.rs:3091`, `agent.rs:42–43, 190–228, 790–791` | Even in Agent mode, the model has no tool to list/browse/count the 125 documents or folders. |
| **P1 — HIGH** | **All 125 docs tagged `doc_type='sop'` & `source_path` omitted from hits** | `backend/rag/ingest_queue.py:302`, `backend/rag/store.py:441`, `backend/rag/service.py:254–279` | Folder taxonomy (`Marine`, `GMC Policy`, `Legal Dispute`, etc.) is invisible to the LLM. |
| **P2 — MEDIUM** | **Broken `chunk_document` `max_chars=900` enforcement** | `backend/rag/service.py:74–133`, `backend/rag/store.py:306, 336` | Avg chunk is `1,899` chars (max `11,491`); embedding silently truncates at `4,000` chars. |
| **P2 — MEDIUM** | **Conflated "Retrieved Hits" vs "Cited Sources" + `KB` ON unconditionally** | `WorkbenchPage.tsx:314, 1105–1131, 2050–2078`, `RunTracePanel.tsx:755–875` | Shows 6 green citation dots even when model answers `"Acknowledged."`. |
| **P3 — LOW** | **Stale `kb_department` sent when `use_kb=false` & non-persisted citations** | `WorkbenchPage.tsx:411–426, 1342–1343, 1356–1357` | Minor payload & reload hygiene issues. |

---

## Why `qwen3.5:9b` *Appeared* Stupid

`qwen3.5:9b` itself is a **strong 9B reasoning model** running locally with `24,576` context window and **2,035 valid 768-dim embeddings**. The "dumb" behavior came from our orchestration choking the model from every angle:
- **No thinking** (`think: false`),
- **No instructions** (bare `[KB_CONTEXT]` dump),
- **No map of the KB** (0 filenames, 0 folder counts, 0 doc totals),
- **Tiny noisy keyhole** (6 stopword-matched, deduplicated-free chunks capped at 6,000 chars),
- **False green citations** making irrelevant hits look authoritative.

Fixing these 5–6 layers transforms LocalCodex from a dumb keyword-matcher into a genuine **corpus-aware reasoning assistant** that knows every folder, policy category, and document in the KB—and thinks through answers with real `<think>` traces.
