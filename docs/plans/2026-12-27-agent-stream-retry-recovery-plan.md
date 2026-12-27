# Audit Report & Recovery Plan: Agent/Stream Auto-Retry, Thinking-Only Recovery & Error UX

**Date:** 2026-12-27  
**Triggering Incident:** `Screenshot 2026-12-27 at 6.30.07 PM.heic`  
**Error Shown:** `missing content or tool_calls in Ollama reply: {"model":"qwen3.5:9b",...,"message":{"role":"assistant","content":"","thinking":"I've successfully created an animated HTML dashboard in the 'policies-visual' folder. The file contains:\n\n1. **Animate..."}}`  
**Context:** All 4 tool calls **succeeded** (`fs.list` 0ms, `fs.mkdir` 1ms, `fs.write` 8ms → `policies-dashboard.html`, `fs.list` 1ms), then the final turn crashed instead of recovering, retrying, or summarizing the completed work.

---

## Part 1 — Root-Cause Audit

| Priority | Root Cause | Exact Location | Consequence |
| :--- | :--- | :--- | :--- |
| **P0** | Thinking-only / empty-content reply hard-aborts `call_ollama_chat` | `agent.rs:985–990`, `agent.rs:1278–1294` | Rejects valid turns where `qwen3.5:9b` puts its summary in `"thinking"` and leaves `"content": ""` (often on `done_reason: "length"`). |
| **P0** | Zero retry / self-recovery on transient failures, empty replies, or truncation | `agent.rs:1278–1294`, `routes.rs:3190–3336` | Single hiccup immediately emits `model_error` and breaks out of the entire run. |
| **P0** | HTTP status line & Ollama `"error"` JSON ignored in all 3 Ollama clients | `agent.rs:976`, `routes.rs:806`, `routes.rs:3196–3203` | Non-200 errors misreported as `"missing content or tool_calls"` (`agent.rs`) or silently swallowed as empty successes (`handle_stream_chat`). |
| **P1** | `done_reason` never parsed anywhere | `agent.rs:812–818, 981–990`, `routes.rs:809–812, 3287–3307` | Truncated thinking replies crash; truncated tool calls degrade silently. |
| **P1** | Silent stream write/read/EOF failures in `handle_stream_chat` | `routes.rs:3191–3192, 3213–3215` | Timeouts, disconnects, and write errors break silently and emit `task_completed` with `full_reply = ""`. |
| **P1** | Completed tool work lost on final-turn failure | `agent.rs:1569, 1592` | Drops exchange from conversation history when `final_reply` is empty; `task_completed` has no `error` / `status` field. |
| **P1** | Frontend has no Retry button, raw JSON error dumps, blank failed turn bubble, and no partial-success banner | `WorkbenchPage.tsx:395, 952–954, 1217–1324, 1391–1425, 1754–1768, 1906–2074`, `RunTracePanel.tsx:14–20, 927–966` | User sees a scary raw JSON blob and has to retype the prompt manually even though `policies-dashboard.html` was already saved. |

---

## Part 2 — Stage-by-Stage Implementation Plan

### Stage 1 — Rust Self-Healing Agent Loop & Robust Ollama Clients
**Owner:** Subagent A (`medium` effort)  
**Files:** `rust_daemon/crates/lc-server/src/agent.rs`, `rust_daemon/crates/lc-server/src/routes.rs`

1. **Parse HTTP status, Ollama `"error"`, and `"done_reason"` cleanly:**
   - Add a shared helper `parse_http_status_and_body(raw: &str) -> (u16, &str)` (and decode basic `Transfer-Encoding: chunked` if detected).
   - Add `done_reason: Option<String>` to `OllamaTurn` (`agent.rs`).
   - Check HTTP status >= 400 and JSON `"error"` field before checking `content` / `tool_calls`.
   - **Allow thinking-only replies to pass out of `call_ollama_chat`** instead of hard-failing with `"missing content or tool_calls"`!
2. **Smart Self-Healing Retry Loop inside `handle_agent_run` (`agent.rs`):**
   - **Transient / transport errors** (TCP reset, timeout, 5xx, malformed JSON, empty both `content` and `thinking`):
     - Retry up to **2 times** with exponential backoff (`500 ms`, `1500 ms`), emitting an SSE `step_retry` / `thinking_delta` or `status` note (`model_loading` / `agent_step` notice) so the user sees recovery happening live!
   - **Thinking-only / empty-content reply** (`tool_calls.is_empty() && content.is_empty() && thinking.is_some()`):
     - Emit `<think>...</think>\n\n` once.
     - Automatically perform a **recovery turn with `think: false`**, appending a concise system/user nudge:
       *"Your previous turn ended inside reasoning without producing a final user-facing answer. Now reply concisely and directly to the user with the final answer (and summarize any files/changes already created if tools succeeded)."*
     - If the recovery turn **also** produces empty content (rare), fall back cleanly to the `thinking` text as the final answer (clearly prefixed with a brief note) — **never crash with raw JSON**!
   - **Partial-success preservation (`agent.rs`):**
     - If an unrecoverable error still happens **after** `tool_calls_count > 0` or files were written:
       - Synthesize a clean partial-completion summary listing what succeeded (e.g., created/written files) and note the model error succinctly (no raw JSON dump!).
       - Save the exchange to conversation history.
       - Include `"failed": true` / `"error": "..."` on `task_completed` SSE event when aborted by error.
   - **Set write timeout** alongside read timeout on `call_ollama_chat` (`agent.rs`) and check `write_all`/`flush` results.
3. **Robust Error Handling & Retry in `handle_stream_chat` (`routes.rs`):**
   - Check HTTP status line & JSON `"error"` field before streaming.
   - Check `write_all`/`flush` errors; emit `model_error` on write failure, read error, or premature empty EOF instead of silently completing as success.
   - Retry **once** on transient connect/empty/5xx error (when **0** content tokens have been streamed yet).
   - Parse `done_reason`; if `done_reason == Some("length")` and `content` is empty (thinking-only truncation), emit a short recovery note or automatically trigger a single non-thinking continuation (`think: false`) to produce the visible answer!
   - Include `"failed": true` and `"error"` on `task_completed` when ending in error.
4. **Unit Tests:** Add targeted unit tests in `agent.rs` for:
   - `parse_http_status_and_body` (200, 404, 500, chunked body).
   - `OllamaTurn` parsing with `thinking`-only + `content: ""` + `done_reason: "length"`.
   - Recovery nudge message generation when tools already ran.

### Stage 2 — Frontend Friendly Errors, Partial-Success Banner & Retry Button
**Owner:** Subagent B (`medium` effort)  
**Files:** `frontend/src/pages/WorkbenchPage.tsx`, `frontend/src/components/RunTracePanel.tsx`

1. **Error Formatting Helper (`formatRunError`):**
   - Extract a concise human-readable `title` + `summary` from backend/Ollama errors (e.g., `"missing content or tool_calls in Ollama reply: {...}"` → `"Model ended reasoning without a final answer"`), preserving the full raw string inside a collapsible `"Technical details"` disclosure + Copy button.
2. **Last-Request Snapshot & One-Click `Retry` Button:**
   - Save the last submitted request (`prompt`, `images`, `agentMode`, `useKb`, `kbDepartment`, `attachedFolder`, etc.) before clearing composer inputs.
   - Wire a `Retry` button on:
     - Top error alert banner (`WorkbenchPage.tsx`),
     - Failed assistant turn card (even if `turn.content` is empty — never render a blank bubble!),
     - `RunTracePanel` error footer (`onRetry` optional prop).
3. **`task_completed` Error Handling:**
   - Check `payload.error` and `payload.failed` directly on `task_completed` even if no prior `model_error` SSE event arrived.
4. **Partial-Success Preservation Banner:**
   - When a turn finishes with `stage === "error"` **and** `toolCalls.some(t => t.ok)` or `filesWritten.length > 0`, show a clear amber callout: *"Work saved before error — N action(s) completed / file(s) preserved"*, listing the saved files alongside **Retry**.
5. **Minor Trace Rail Polish (`RunTracePanel.tsx`):**
   - Mark `toolsStatus` cleanly when some tools failed (amber/warning or keep clear count).

---

## Part 3 — Verification Plan
1. `cd rust_daemon && cargo check --package lc-server && cargo test --package lc-server --lib --quiet`
2. `cd frontend && npx tsc --noEmit && npm run build`
3. Restart `lc-server` (`LC_DEV_AUTH=1`) with the rebuilt binary so both `:8080` and `:3000` run the self-healing retry & recovery engine live.
