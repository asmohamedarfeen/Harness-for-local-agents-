# Agent Mode Codex-Parity Upgrade — Stage-by-Stage Plan

> **Date:** 2026-12-27  
> **Companion Audit:** [`../AGENT_MODE_AUDIT.md`](../AGENT_MODE_AUDIT.md)  
> **Baseline:** `v4.0.0` (`c3773fd` + local workspace/agent fixes)  
> **Goal:** Upgrade LocalCodex Agent Mode from a single-tool-per-turn prompt loop into a reliable, multi-turn coding agent capable of reading, editing, creating, appending, deleting, moving, verifying, and documenting real codebases inside the mounted workspace.

---

## Execution Order

```mermaid
flowchart LR
    S1["Stage 1 (A1)\nTrue role:'tool' Loop\nMulti-Tool + Limits"] --> S2["Stage 2 (A2)\nfs.delete / fs.rename\nfs.mkdir / line ranges\nPersist workspace.json"]
    S2 --> S3["Stage 3 (A3)\nJailed shell.exec\ngit.status / git.diff"]
    S3 --> S4["Stage 4 (A4)\nTests, Rebuild, Restart\nLive E2E Verification"]
```

---

## Stage 1 (`A1`) — True Multi-Turn Tool Loop Protocol & Higher Limits

### Detailed Plan
- **Root Cause Fixed:** `agent.rs` previously appended a fake `role: "user"` message saying *"Now continue or provide the final answer to the user in plain Markdown."*, causing `qwen3.5:9b` to dump HTML/code in chat instead of calling `fs.edit` / `fs.write`.
- **Owned Files:** `rust_daemon/crates/lc-server/src/agent.rs`
- **Changes:**
  1. Introduce internal `AgentMessage` enum/struct supporting:
     - Standard `role: "system" | "user" | "assistant"` messages with `content`
     - Assistant messages carrying native `tool_calls_json` (`"tool_calls":[...]`)
     - Real `role: "tool"` messages carrying the tool result JSON
  2. Parse **ALL** tool calls in Ollama's `message.tool_calls[]` array via `parse_all_native_tool_calls(body)` instead of stopping at index `0`.
  3. Execute every tool call in the turn sequentially, emitting `tool_call` / `tool_result` / `file_written` SSE events for each, and appending a real `role: "tool"` message for each result.
  4. Remove the premature *"Now continue or provide the final answer to the user in plain Markdown."* nudge.
  5. Strengthen `AGENT_SYSTEM_PROMPT` and workspace prompt:
     - Remove *"You may call ONE local tool per turn"*.
     - Add explicit rule: **when asked to create/edit/append/delete/rename a file in the active workspace, ALWAYS execute the corresponding `fs.*` tool first — NEVER paste replacement code in chat without modifying the file on disk.**
  6. Raise `MAX_AGENT_TURNS` from `6` → `25`.
  7. Raise `num_predict` from `2048` → `8192`.
- **Verification:** Unit tests for `parse_all_native_tool_calls` (multi-call array) and `AgentMessage` JSON serialization.

---

## Stage 2 (`A2`) — Full Workspace Filesystem Tool Suite & Persistence

### Detailed Plan
- **Root Cause Fixed:** Missing `fs.delete`, `fs.rename`, `fs.mkdir`, line-range reads, and `workspace_root` vanishing on every `lc-server` restart.
- **Owned Files:**
  - Slice 2A (`medium`): `rust_daemon/crates/lc-server/src/workspace.rs`
  - Slice 2B (`medium`): `rust_daemon/crates/lc-server/src/agent.rs`
  - Slice 2C (`low`): `rust_daemon/crates/lc-server/src/main.rs` (reload persisted workspace on boot)
- **Changes:**
  1. `workspace.rs`:
     - `delete_path_with_backup(root, backups, rel_path, now_ms)` — safely deletes a jailed file (backing up UTF-8 content for undo) or empty directory.
     - `rename_path_jailed(root, backups, from_rel, to_rel, now_ms)` — moves/renames files or directories strictly inside `root` (blocks escaping `root` or overwriting sensitive paths).
     - `create_dir_jailed(root, rel_path)` — creates directory/parents strictly inside `root`.
     - `read_file_lines(root, rel_path, start_line, end_line)` — line-range reading with total line count metadata for large files.
     - `save_persisted_workspace(root)` / `load_persisted_workspace()` — persists active folder path in `data/workspace.json`.
  2. `agent.rs`:
     - Expose `fs.delete`, `fs.rename`, `fs.mkdir`, and optional `start_line`/`end_line` on `fs.read` in `build_ollama_tools_json`, `is_workspace_tool`, `is_workspace_write_tool`, and `execute_workspace_tool`.
     - Call `workspace::save_persisted_workspace` on workspace open/clear.
  3. `main.rs`:
     - Load `data/workspace.json` on startup so the mounted folder survives restarts automatically.
- **Verification:** Rust unit tests for `fs.delete`, `fs.rename`, `fs.mkdir`, line-range `fs.read`, and `data/workspace.json` round-trip.

---

## Stage 3 (`A3`) — Jailed `shell.exec` & Read-Only `git.*` Verification Tools

### Detailed Plan
- **Root Cause Fixed:** Agent cannot run tests, builds, linters, or inspect `git status`/`git diff` to verify its edits.
- **Owned Files:**
  - `rust_daemon/crates/lc-server/src/workspace.rs` (helper `run_workspace_command`)
  - `rust_daemon/crates/lc-server/src/agent.rs` (tool schemas & dispatch)
- **Changes:**
  1. Implement `run_workspace_command(root, cmd_str, timeout_secs)` inside `workspace.rs`:
     - Runs via `sh -c` (or `cmd /C` on Windows) with `current_dir(root)`.
     - Hard timeout (`30s` default, capped at `120s`) and stdout/stderr truncation (`16 KB` per stream).
     - Returns `{exit_code, stdout, stderr, timed_out}`.
  2. Expose in `agent.rs`:
     - `shell.exec` (`args: {"command": "...", "timeout_secs": 30}`) — blocked in `Plan Only` mode, allowed in `Review Gate` & `Sandbox Auto`, audited with `agent_shell_exec`.
     - `git.status` (read-only `git status --short`)
     - `git.diff` (read-only `git diff --stat && git diff`)
- **Verification:** Unit tests for `run_workspace_command` (stdout capture, non-zero exit code, timeout enforcement) and `git.status`.

---

## Stage 4 (`A4`) — Full Test Suite, Rebuild, Restart & Live BrowserOS neo E2E

### Detailed Plan
1. Run `cd rust_daemon && cargo test --offline -p lc-server && cargo build -p lc-server`.
2. Restart `scripts/start_local.sh` cleanly (`task-170` replaced).
3. Verify in **BrowserOS neo** (`http://127.0.0.1:3000`):
   - Confirm `Folder: sovereign-demo-test` auto-persisted across restart.
   - Ask the agent to modify a test file on disk (`fs.edit` / `fs.write`), verify it **actually writes the file** instead of printing code in chat, verify the edit on disk, and verify `shell.exec` / `fs.delete` clean up properly.
