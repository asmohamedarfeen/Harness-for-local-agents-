# LocalCodex Agent Mode Audit Report

> **Date:** 2026-12-27  
> **Codebase Version:** `v4.0.0` (`c3773fd` + local workspace/agent fixes)  
> **Active Model Tested:** `qwen3.5:9b` (`metal-24gb`, Ollama loopback `127.0.0.1:11434`)  
> **Verdict:** **Yes — your diagnosis is right.** Agent Mode can now *read* and *write* files when nudged correctly, **but its architecture is still far behind Codex / Antigravity**. It stops after reading and prints code in chat because of a broken multi-turn tool protocol, missing core tools, a hard 6-turn cap, disabled reasoning, and no verification loop.

---

## Executive Summary

In your latest screenshot (`conv-1798365934368-21es`, `agent-6`):
1. The model **did** successfully call `fs.read` (`1ms`, `ok: true`) on `index.html`.
2. On turn 2, instead of calling `fs.edit` or `fs.write` to update the file on disk, it dumped the entire updated HTML as a Markdown code block in chat.
3. The root cause is **not** that the file system is broken (`fs.write` worked when tested directly). The root cause is **how `agent.rs` runs the tool loop and what tools exist**.

---

## 1. Critical Bugs Stopping Agent Mode Right Now

### 1.1 Broken Multi-Turn Tool Protocol (Biggest Cause of "Prints Code Instead of Editing")
- **File:** `rust_daemon/crates/lc-server/src/agent.rs` (lines 1166–1170)
- **What the code does today:**
  ```rust
  messages.push(ChatMessage { role: "assistant".into(), content: reply });
  messages.push(ChatMessage {
      role: "user".into(),
      content: format!(
          "Tool `{}` result: {result_json}\nNow continue or provide the final answer to the user in plain Markdown.",
          call.tool
      ),
  });
  ```
- **Why this breaks:**
  - Ollama's native tool-calling models (including `qwen3.5:9b`) expect a proper `role: "assistant"` message carrying `tool_calls` followed by a `role: "tool"` message carrying the result.
  - Instead, `agent.rs` **spoofs a `role: "user"` message** that literally says:
    > *"Now continue or provide the final answer to the user in plain Markdown."*
  - Immediately after reading `index.html`, the model treats that nudge as a signal to **stop calling tools** and answer with a Markdown code block instead of invoking `fs.edit` / `fs.write`.

### 1.2 Single Tool Call Per Turn Only
- **File:** `rust_daemon/crates/lc-server/src/agent.rs` (`parse_native_tool_call`)
- `parse_native_tool_call` only parses the **first** item in `tool_calls[]` (`extract_raw_object(&arr, "function")`).
- Real coding agents routinely emit multiple reads/searches/edits in parallel in one turn; here, any second tool call emitted by the model is silently dropped.

### 1.3 System Prompt Discourages Multi-Step Tool Execution
- **File:** `rust_daemon/crates/lc-server/src/agent.rs` (`AGENT_SYSTEM_PROMPT`, line 35)
- `AGENT_SYSTEM_PROMPT` tells the model: *"You may call ONE local tool per turn..."* and *"When you have the final answer for the user, reply in plain Markdown"*, with **no instruction** to never dump replacement code in chat when the user asked to modify a file on disk.

### 1.4 Hard 6-Turn Loop Limit
- **File:** `rust_daemon/crates/lc-server/src/agent.rs` (line 31)
- `const MAX_AGENT_TURNS: u32 = 6;`
- Complex engineering tasks (explore repo → search → read 4 files → edit 3 files → run tests → fix error → re-test → summarize) easily require **15–40+ turns**. With only 6 turns (and 1 tool call per turn), the agent cannot examine a real codebase or finish multi-file tasks.

### 1.5 Reasoning (`think`) Is Forced Off
- **File:** `rust_daemon/crates/lc-server/src/agent.rs` (line 776) & `config/profiles/metal-24gb.yaml`
- `let think = plan.think.unwrap_or(false);`
- `qwen3.5:9b` runs with `"think": false` in Agent Mode, disabling step-by-step planning before deciding whether to inspect, edit, or verify.

### 1.6 Small Output Token Cap (`num_predict: 2048`)
- **File:** `rust_daemon/crates/lc-server/src/agent.rs` (line 640)
- `num_predict` is hardcoded to `2048`. Writing full source files, documentation (`.md`), or large edits truncates silently mid-JSON or mid-file.

### 1.7 Workspace Root Is Not Persisted Across Server Restarts
- **File:** `rust_daemon/crates/lc-server/src/main.rs` / `lib.rs`
- `workspace_root` lives only in RAM inside `AppState`. Every restart of `lc-server` clears the mounted folder silently until the user re-selects it.

### 1.8 No Streaming Inside Agent Mode
- **File:** `rust_daemon/crates/lc-server/src/agent.rs` (line 640)
- `"stream": false` blocks until the entire turn finishes, so long edits look frozen in the UI.

---

## 2. Missing Tool Capabilities (Gap vs Codex / Antigravity)

| Capability | Current Status in LocalCodex | Why It Matters |
| :--- | :--- | :--- |
| **List / Read / Search files** | Partial (`fs.list`, `fs.read`, `fs.search`) | `fs.read` has no `start_line`/`end_line` pagination; `fs.search` is plain substring (no regex or glob filter). |
| **Create / Overwrite / Append** | Live (`fs.write`, `fs.append`) | Works, but single `fs.write` truncates on files larger than ~2048 tokens. |
| **Edit existing file** | Partial (`fs.edit`) | Single exact-match `replacen(..., 1)` only — no multi-hunk patch, no unified diff, no fuzzy/line-range edit. |
| **Delete file / directory** | **Missing** | No `fs.delete` tool in `workspace.rs` or `agent.rs`. |
| **Rename / Move file** | **Missing** | No `fs.rename` / `fs.move` tool. |
| **Create directory** | **Missing** | No explicit `fs.mkdir` tool (only created implicitly as parent of `fs.write`). |
| **Terminal / Shell execution** | **Missing** | No `shell.exec` / `terminal.run` tool. The agent **cannot** run `pytest`, `cargo test`, `npm run build`, linters, formatters, or verify its own edits! |
| **Git tools** | **Missing** | No `git.status`, `git.diff`, `git.log`, or branch/checkpoint tools. |
| **Approval / Diff Review Gate** | **Stubbed** | `Review Gate` (`request_review`) does not pause and show a diff for user approval; writes auto-apply with an in-memory backup stack (max 50). |
| **Codebase map / symbol index** | **Missing** | No AST/symbol outline or repo summary tool for examining large codebases within a 24K context window. |
| **Error recovery & self-verification** | **Missing** | Without shell/test execution, the agent can edit code blindly and never knows if it compiles or passes tests. |

---

## 3. Model & Harness Gap

Even with every bug above fixed, there is a natural capability difference between:
- **Local `qwen3.5:9b`** (9B dense model, `24,576` context, `metal-24gb`) — good for focused file reads, small/medium edits, markdown docs, and simple scripts **when** guided by strict tool schemas and a proper `role: "tool"` loop.
- **Frontier coding agents (Codex / Antigravity)** — rely on much larger reasoning models + 128K–1M context + full shell/git/browser/subagent tool suites + automatic test/build verification loops.

On `metal-24gb`, routing complex coding tasks to **`gemma4:26b`** (already configured in `config/profiles/metal-24gb.yaml` as the `heavy` role) or a dedicated coding model will significantly improve multi-file edit accuracy once the harness itself is fixed.

---

## 4. Recommended Fix Order (To Make Agent Mode Work Like Codex)

1. **Fix the multi-turn tool loop protocol (`agent.rs`):**
   - Store structured `tool_calls` on assistant messages and append real `role: "tool"` responses instead of fake `role: "user"` messages.
   - Remove *"Now continue or provide the final answer to the user in plain Markdown."*
   - Parse and execute **all** tool calls in `tool_calls[]` per turn (not just index `0`).
   - Add an explicit rule to the workspace prompt: *"When asked to change/create/append/delete a file, NEVER paste the code in chat without first calling the corresponding `fs.*` tool."*
2. **Raise limits & enable reasoning (`agent.rs`):**
   - Increase `MAX_AGENT_TURNS` from `6` to `25` (configurable via env/mode).
   - Raise `num_predict` from `2048` to `4096`–`8192`.
   - Enable `think: true` for planner/coder Agent Mode turns (or expose a Thinking toggle).
3. **Add missing filesystem & engineering tools (`workspace.rs`, `agent.rs`):**
   - `fs.delete` (with backup/trash), `fs.rename` / `fs.move`, `fs.mkdir`.
   - Line-range reading (`start_line`, `end_line`) in `fs.read` + regex/glob support in `fs.search`.
   - Multi-edit support (`edits: [{target, replacement}]`) in `fs.edit`.
   - Jailed `shell.exec` (allowlisted or sandboxed commands like `pytest`, `cargo test`, `npm run build`, `git status`, `git diff`) gated by `Review Gate` / `Sandbox Auto` / `Plan Only`.
4. **Persist `workspace_root` on disk (`data/workspace.json`):**
   - Reload the active folder automatically on server restart.
5. **Enforce real `Review Gate` diff preview (frontend + daemon):**
   - For `Review Gate`, emit a proposed diff event and pause for user Approve/Reject instead of silently applying writes.
6. **Add a clean `Coder` / `Heavy` model selector in the UI:**
   - Let users switch between `qwen3.5:9b` (fast) and `gemma4:26b` (heavy coding/architecture) for complex multi-file work.

---

## Key Files Inspected
- `rust_daemon/crates/lc-server/src/agent.rs` — Tool loop, prompt, Ollama request payload, `MAX_AGENT_TURNS`, `parse_native_tool_call`, `execute_workspace_tool`
- `rust_daemon/crates/lc-server/src/workspace.rs` — Available jailed filesystem operations (`list_tree`, `read_file_text`, `write_file_with_backup`, `edit_file_with_backup`, `append_file_with_backup`, `search_text`, `undo_last_backup`)
- `config/profiles/metal-24gb.yaml` — Model roles, context limits, and `think` configuration
- `rust_daemon/data/audit/audit.jsonl` & `rust_daemon/data/memory/conversations/conv-1798365934368-21es.json` — Live execution evidence
