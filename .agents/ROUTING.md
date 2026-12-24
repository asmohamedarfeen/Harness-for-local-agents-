# Agent-Side Swarm & Auto-Effort Routing Guide

> Applies to **Antigravity**, **Codex CLI**, and **Claude Code** working on this repository.  
> **Important:** This is **NOT** part of the `LocalCodex` application runtime — it governs how our **coding agents** split work into parallel sub-agents and auto-switch between `low` and `medium` effort.

Machine-readable policy: [swarm-routing.yaml](./swarm-routing.yaml)

---

## 1. How the Orchestrator Agent Decides (`low` vs `medium`)

Before spawning each parallel sub-agent slice, the **parent orchestrator agent** inspects the slice and chooses its effort tier automatically:

| Effort | When the Agent Picks It | Antigravity | Codex CLI | Claude Code |
| :--- | :--- | :--- | :--- | :--- |
| **`low`** | Scaffolding, stubs, `.gitkeep`, config/YAML boilerplate, formatting, typo fixes, targeted search, simple `<40`-line edits | `Model: "flash"` *(or `flash_lite`)* | `reasoning_effort: low` *(fast/mini tier)* | `haiku` *(`low` effort)* |
| **`medium`** | Core feature code, multi-file refactors, security/RBAC/sandbox logic, debugging, complex tests, code review | `Model: "inherit"` *(session model)* | `reasoning_effort: medium` *(default Codex)* | `sonnet` *(`medium` effort)* |

## 2. Parallel Swarm Rules

1. **Disjoint ownership only:** Every parallel sub-agent gets an explicit list of owned files/folders. Sibling sub-agents **never** edit the same file.
2. **Bounded parallelism:** Run **2–4 parallel sub-agents** for medium/large tasks; skip sub-agents entirely for tiny single-file (`<30`-line) edits.
3. **Max depth = 1:** Sub-agents do not spawn nested sub-agents unless explicitly approved.
4. **Parent owns integration:** The parent agent reviews diffs, runs combined tests/hooks, updates `CHANGELOG.md` / `docs/VERSION_LEDGER.md`, and commits.

## 3. Automatic Escalation (`low → medium`)

If a `low`-effort sub-agent hits:
- **2 consecutive failures** (test, lint, syntax, or build),
- **unexpected ambiguity or interface coupling**, or
- **scope growth** beyond its bounded slice,

the parent agent **automatically escalates** that slice to `medium` effort, attaching the exact error context so it is fixed cleanly on the next pass.

## 4. Every Sub-Agent Prompt Must Include

1. Exact **owned paths** (what it may create/edit)
2. Exact **forbidden paths** (what it must never touch)
3. Exact **goal** and constraints
4. **Verification command** to run before reporting back
5. **Concise output format** (created/edited files + command output)
