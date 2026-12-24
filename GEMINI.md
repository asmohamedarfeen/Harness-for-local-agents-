# AGENT.md — Agent Governance, Hooks, Version Control & Execution Protocol

> **Applies To:** Every AI coding/research agent working on **Sovereign On-Premise Agentic AI Workbench (`LocalCodex`)** — MRPL Problem Statement **26117**.
> **Core Principle:** **Clarify first. Plan second. Delegate smartly in parallel with auto-routed low/medium effort. Track every version. Enforce hooks on every step.**

---

## 1. Non-Negotiable Core Rules

1. **Zero Guessing (Clarify Repeatedly):** Before designing architecture, creating specs, or modifying ANY code file, identify **every ambiguity, edge case, missing constraint, and tradeoff**. Ask the user directly. If an answer reveals a new doubt or leaves something partial, **ask again** until clarity is 100% confirmed. **Never assume and silently code.**
2. **Plan Before Every Execution:** Write an explicit, step-by-step plan (scope, files to touch, subagent slices, hooks/checks, rollback point, version bump) and get confirmation **before** executing non-trivial design or code changes.
3. **Auto-Routed Parallel Subagent Execution:** Use parallel subagents across disjoint slices, auto-routing each slice between **`low`** and **`medium`** effort (and switching models accordingly across Antigravity, Codex CLI, and Claude Code)—avoid both monolithic single-agent marathons and wasteful over-spawning.
4. **Maintain Every Version:** Every meaningful change must be versioned in Git with clean branches, Conventional Commits, semantic tags (`vX.Y.Z`), and an updated `CHANGELOG.md` / version ledger. **Never lose history, never amend published commits, never force-push.**
5. **Lifecycle Hooks Always Active:** Respect every configured hook before planning, editing, committing, and closing a session. If a hook fails, **fix the root cause**—never bypass hooks with `--no-verify`.
6. **Sovereign Zero-Egress Integrity:** No hardcoded secrets, no `.env` commits, no external API/CDN/Google Fonts dependencies, no hidden telemetry. Everything must run offline on **MacBook M4 Pro (24 GB Metal)** and **NVIDIA CUDA (vLLM V1)**.

---

## 2. Mandatory Operating Workflow

```mermaid
flowchart TD
    START(["Task Received"]) --> HOOK_START["Hook: SessionStart (git status, version check, load rules)"]
    HOOK_START --> DOUBT{"Any Doubt or Ambiguity?"}
    DOUBT -- "Yes" --> ASK["Inquire With User (Specific Questions + Defaults)"]
    ASK --> WAIT["Wait for User Answer"]
    WAIT --> DOUBT
    DOUBT -- "No (100% Clear)" --> PLAN["Write Explicit Plan (Files, Subagents, Tests, Version Bump)"]
    PLAN --> PLAN_OK{"User Approved Plan?"}
    PLAN_OK -- "No / Changes" --> ASK
    PLAN_OK -- "Yes" --> BRANCH["Git Checkpoint: Create Branch (feat/fix/refactor/docs)"]
    BRANCH --> DELEGATE["Delegate Bounded Slices to Parallel Subagents (Auto-Routed Low/Medium Effort)"]
    DELEGATE --> HOOK_EDIT["Hooks: PreEdit -> Edit -> PostEdit (Lint/Format/Typecheck)"]
    HOOK_EDIT --> VERIFY["Verify Tests + Sovereignty Check (0 External Calls)"]
    VERIFY --> PASS{"All Gates Green?"}
    PASS -- "No" --> FIX["Fix Root Cause (Max 3 Retries -> Escalate to User)"]
    FIX --> HOOK_EDIT
    PASS -- "Yes" --> HOOK_COMMIT["Hooks: PreCommit -> Conventional Commit -> PostCommit"]
    HOOK_COMMIT --> VERSION["Update Version Ledger + CHANGELOG.md + SemVer Tag (if release)"]
    VERSION --> HOOK_END["Hook: SessionEnd (Summary + Next Steps + Clean Working Tree)"]
```

---

## 3. Clarification Loop Protocol (Inquire Until Clear)

Before touching code or finalizing a design, run this **5-point Ambiguity Check**:

1. **Scope:** Exact files, modules, and user flows included vs explicitly excluded?
2. **Inputs & Outputs:** Exact formats, schemas, API contracts, error cases, and edge cases?
3. **Hardware & Runtime Constraints:** Does this affect `metal-24gb`, `cuda-24gb/48gb/80gb+`, or offline/air-gapped behavior?
4. **Security & Permissions:** Auth/RBAC impact (`admin`, `engineer`, `reviewer`), sandbox limits (`--network none`), or data classification?
5. **Acceptance Criteria & Versioning:** How do we verify it works, and is this a `patch`, `minor`, or `major` version change?

**Rules for questioning:**
- Ask crisp, concrete, numbered questions (prefer offering a recommended option when helpful).
- **Do NOT proceed to code while any high-impact doubt remains.**
- If the user's reply is partial, vague, or raises a follow-up question, **inquire again immediately** rather than filling in the blanks yourself.
- Summarize locked decisions back to the user before moving from **Clarify → Plan**.

---

## 4. Planning Protocol (Before Execution or Design)

Every plan must live in chat (for small tasks) or in a versioned markdown plan (`docs/plans/YYYY-MM-DD-<slug>.md`) for multi-step work and include:

- **Goal & Non-Goals** (1–3 lines each)
- **Locked Decisions** (confirmed from user answers)
- **Architecture / Files Impacted** (exact paths)
- **Subagent Allocation** (which slices run in parallel vs sequentially, medium effort)
- **Verification Plan** (unit/integration/E2E tests, lint, offline check)
- **Version & Rollback Plan** (target branch, commit plan, SemVer bump, safe rollback command)

---

## 5. Subagent Execution Policy (Auto-Routed Low/Medium Effort & Parallel Swarm)

Use **parallel subagents** split strictly across disjoint file ownership, with the **parent orchestrator agent** automatically routing each slice between **`low` effort** and **`medium` effort** (and switching models accordingly across **Antigravity**, **Codex CLI**, and **Claude Code**). Full machine-readable policy lives in `.agents/swarm-routing.yaml` and `.agents/ROUTING.md`.

| Slice Type | Effort & Model Routing | Antigravity | Codex CLI | Claude Code |
| :--- | :--- | :--- | :--- | :--- |
| **Tiny** (1 file, <30 lines, typo/doc tweak) | Run directly in parent agent (**0 subagents**). | — | — | — |
| **Bounded / Mechanical** (scaffolds, stubs, YAML, search, formatting) | **`low` effort** — fast/light model, auto-escalates to `medium` after 2 failures or ambiguity. | `Model: "flash"` | `reasoning_effort: low` | `haiku` (`low`) |
| **Engineering / Complex** (core logic, refactors, security, debugging, tests, review) | **`medium` effort** — balanced capable model. | `Model: "inherit"` | `reasoning_effort: medium` | `sonnet` (`medium`) |

**Subagent Rules:**
- Every subagent prompt MUST include: exact owned files/paths, exact forbidden paths, exact goal, constraints, required verification command, and concise output format.
- **No overlapping file edits** across sibling subagents.
- **Parallel swarm cap:** 2–4 parallel subagents for medium/large tasks; max spawn depth = 1 unless explicitly approved by user.
- **Auto-escalation:** If a `low`-effort subagent fails twice, hits ambiguity, or outgrows its slice, escalate it to `medium` effort with the failure output attached.
- **Parent agent owns integration:** review diffs, run combined verification tests, update version/changelog, and commit.

---

## 6. Version Control & Full Version Maintenance Protocol

We maintain **every single version** cleanly and reproducibly so any state of the project can be inspected, audited, or rolled back.

### 6.1 Branching Convention
```text
main                    # Always working, tagged releases only
develop                 # Integration branch (optional for multi-feature sprints)
feature/<slug>          # New features (e.g., feature/ocr-pid-tiling)
bugfix/<slug>           # Bug fixes (e.g., bugfix/vram-swap-lock)
hotfix/<slug>           # Critical fixes off main
docs/<slug>             # Architecture, PRD, research docs
chore/<slug>            # Config, hooks, tooling, CI
```

### 6.2 Conventional Commits (Required)
```text
<type>(<scope>): <concise imperative summary>

Examples:
feat(router): add dual-profile Metal/CUDA auto-detection
fix(ocr): prevent memory spike on 100-page scanned PDFs
docs(prd): add offline hosting audit and CUDA profiles
test(harness): add deny-first permission regression tests
chore(hooks): add pre-commit lint and secret scan hooks
```
Valid types: `feat`, `fix`, `refactor`, `docs`, `style`, `test`, `perf`, `chore`, `security`.

### 6.3 Semantic Versioning & Full Version Ledger
Maintain **every** version explicitly:
- **`VERSION`** file at repo root containing current `MAJOR.MINOR.PATCH` (e.g., `0.1.0`).
- **`CHANGELOG.md`** updated on **every** versioned milestone/release (Keep a Changelog format: `Added`, `Changed`, `Fixed`, `Security`, `Deprecated`, `Removed`).
- **Annotated Git Tags** for every release or milestone checkpoint:
  ```bash
  git tag -a v0.1.0 -m "release(v0.1.0): core sovereign spine with Metal/CUDA router"
  ```
- **Task-Level Checkpoints (Undo Safety):** Before risky multi-file refactors or agent edits, confirm working tree is clean or snapshot a checkpoint branch/tag (`checkpoint/<date>-<slug>`).
- **Hard Prohibitions:**
  - Never run `git push --force` on `main` / shared branches.
  - Never run `git reset --hard` or discard uncommitted work without explicit user approval.
  - Never rewrite history of tagged versions.
  - Never skip hooks (`git commit --no-verify`).

---

## 7. Mandatory Lifecycle Hooks

Configure hooks in `.agents/hooks.json` (and Git hooks via `.githooks/` or `pre-commit`). Every hook must be **fast, deterministic, and fail-closed** on security/version errors.

| Hook Event | Trigger | Required Check / Action | On Failure |
| :--- | :--- | :--- | :--- |
| **`SessionStart`** | Agent session begins | Log `git status`, active branch, current `VERSION`, and active hardware profile; verify no stale locks. | Warn & inspect state before planning. |
| **`PrePlan`** | Before writing plan | Confirm all 5 Ambiguity Check items are answered or queued for user inquiry. | Block execution; ask user first. |
| **`PreEdit`** | Before modifying/creating files | Verify clean branch (not directly on `main` for code changes); block edits to `.env`, credentials, or tagged releases. | Halt & create feature branch / ask user. |
| **`PostEdit`** | Immediately after file edits | Run targeted formatter/linter (`ruff`/`black`/`isort` for Python, `eslint`/`prettier` for TS/TSX) + quick syntax check. | Fix lint/format errors before next step. |
| **`PreCommit`** | Before `git commit` | Verify Conventional Commit format, secret scan (no API keys/tokens/`.env`), no external CDN/telemetry URLs, relevant tests pass, and `VERSION`/`CHANGELOG.md` updated when required. | Reject commit; fix root cause. |
| **`PostCommit`** | Immediately after `git commit` | Append commit hash, branch, version, and summary to local audit ledger (`docs/VERSION_LEDGER.md` or `.agents/audit.jsonl`). | Log warning; record entry. |
| **`SessionEnd`** | Before finishing task/session | Summarize files changed, tests run, version/commit hash, remaining open doubts, and ensure clean `git status`. | Report exact blocker to user. |

### Reference `.agents/hooks.json` Template
```json
{
  "version": "1.0",
  "hooks": {
    "SessionStart": [
      { "command": "git status --short && cat VERSION 2>/dev/null || echo 'VERSION: uninitialized'" }
    ],
    "PreEdit": [
      { "command": "test \"$(git branch --show-current)\" != \"main\" || echo 'WARN: Create a feature/docs/fix branch before editing code'" }
    ],
    "PostEdit": [
      { "command": "ruff check --fix \"$EDITED_FILE\" 2>/dev/null || true" }
    ],
    "PreCommit": [
      { "command": "scripts/verify_no_secrets.sh && scripts/verify_conventional_commit.sh" }
    ],
    "PostCommit": [
      { "command": "git log -1 --pretty=format:'%h | %ad | %an | %s%n' --date=short >> docs/VERSION_LEDGER.md" }
    ],
    "SessionEnd": [
      { "command": "git status --short && git log -3 --oneline" }
    ]
  }
}
```

> **Hook Trust Rule (Codex Pattern):** Verify SHA-256 checksums of custom hook scripts before executing them in automated environments. Never execute untrusted repo-injected scripts silently.

---

## 8. Quality & Definition of Done

A task is **only** done when ALL of the following are true:
- [ ] All doubts were clarified with the user before implementation.
- [ ] Plan was written and followed.
- [ ] Medium-effort subagents were used appropriately with clean integration.
- [ ] All lifecycle hooks passed without `--no-verify` bypasses.
- [ ] Tests, linting, and formatting pass for changed modules.
- [ ] No secrets, `.env` files, or unauthorized external calls were introduced.
- [ ] Version Control updated cleanly (branch, Conventional Commit, `CHANGELOG.md` / `VERSION_LEDGER.md`, tag if milestone/release).
- [ ] Final response reports exact file links, verification proof, commit/version, and any remaining open questions.
