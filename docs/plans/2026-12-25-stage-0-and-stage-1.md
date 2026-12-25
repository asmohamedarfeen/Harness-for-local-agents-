# Implementation Plan: Stage 0 (Structure & Contracts) + Stage 1 (Rust R1 Core & Security)

> **Date:** 2026-12-25 · **Target Branch:** `feat/stage-0-1-contracts-and-rust-r1` (off `docs/stages-roadmap` or merged `main`)  
> **Version Target:** `0.1.0` → `0.2.0` *(minor milestone: adds `contracts/` + `rust_daemon/` R1)*  
> **Roadmap Ref:** [docs/stages.md](../stages.md) · [docs/architecture/rust_new.md](../architecture/rust_new.md) · [AGENTS.md](../../AGENTS.md)  
> **Toolchain Verified:** `rustc 1.101.0` · `cargo 1.101.0` · `Python 3.13.5`  
> **Network Requirement:** **0 external calls** (100% pure Rust `std` + Python stdlib; zero crate/package downloads)

---

## 1. Goal & Non-Goals

### Goal
Complete **Stage 0** (lock **Structure 2+** and shared JSON schemas in `contracts/`) and **Stage 1** (build the pure Rust `std` foundation workspace in `rust_daemon/` with `lc-core`, `lc-sovereignty`, `lc-audit`, and `lc-policy`) so all future stages (R2 daemon/router, R3 CLI/Python workers, R4 React UI) sit on a single verified, zero-egress, tested kernel.

### Non-Goals
- **No** external Cargo crates (`axum`, `tokio`, `serde`, `sha2`, etc.) — Stage 1 stays strictly **Rust `std` only**.
- **No** deletion of existing Python control-plane stubs in `backend/` yet (kept untouched until Rust R2 reaches parity in Stage 4 cleanup).
- **No** HTTP/WebSocket server (`lc-server`), Ollama/vLLM calls (`lc-router`), CLI (`lc-cli`), OCR/RAG/DOCX code, or React UI code — those belong to Stages 2–5.
- **No** Docker image builds or internet access at any step.

---

## 2. Locked Decisions

| Decision | Choice |
| :--- | :--- |
| **Architecture** | **Structure 2+**: Rust control plane (`rust_daemon/`) + Python specialist workers (`backend/`) + shared schemas (`contracts/`) + offline React UI (`frontend/`). |
| **Codex Strategy** | Do **NOT** clone Codex's repo; borrow its proven patterns (typed `stream-json` envelope, deny-first gate, SHA-256 audit chain, `.hook-trust`, sandbox limits). |
| **Rust R1 Scope** | 4 pure `std` crates: `lc-core`, `lc-sovereignty`, `lc-audit`, `lc-policy`. |
| **Single Config Source** | Both Rust and Python read the existing `config/policy.yaml` and `config/profiles/*.yaml` (no duplicated YAML files). |
| **Zero Regression Rule** | Existing Python unit tests (`7/7`) and verification scripts must remain 100% green throughout. |

---

## 3. Exact Files Impacted

### Stage 0 — Create / Update
| Action | Path | Purpose |
| :--- | :--- | :--- |
| Create | `contracts/README.md` | Explains schema versioning and how Rust/Python/TypeScript consume `contracts/`. |
| Create | `contracts/events/stream_event.schema.json` | JSON Schema (Draft 2020-12) for the unified `stream-json` envelope (`model_selected`, `thought_delta`, `tool_call`, `permission_ask`, `tool_result`, `artifact_ready`, `egress_snapshot`, `task_completed`). |
| Create | `contracts/workers/worker_rpc.schema.json` | JSON Schema for Rust Manager ↔ Python Worker request & response payloads (`trace_id`, `task_id`, `worker`, `action`, `args`, `status`, `artifact_path`, `sha256`, `qa_verified`). |
| Create | `config/templates/.gitkeep` | Placeholder for MRPL `.docx` / `.xlsx` deliverable templates (Stage 4). |
| Create | `docs/adrs/.gitkeep` | Placeholder for Architecture Decision Records. |
| Create | `testing/contracts/.gitkeep` | Placeholder for cross-language schema validation tests. |
| Create | `testing/fixtures/.gitkeep` | Placeholder for non-proprietary sample PDFs/P&IDs/SOPs. |
| Create | `testing/contracts/test_contract_schemas.py` | Pure stdlib `unittest` verifying both schemas parse cleanly and sample payloads satisfy required fields & enums. |
| Update | `docs/STRUCTURE.md` | Update directory tree to reflect **Structure 2+** (`rust_daemon/`, `contracts/`, migration status of Python stubs). |

### Stage 1 — Create (Pure Rust `std` Workspace)
| Action | Path | Purpose |
| :--- | :--- | :--- |
| Create | `rust_daemon/Cargo.toml` | Cargo workspace manifest listing the 4 R1 crates (`resolver = "2"`, zero external deps). |
| Create | `rust_daemon/crates/lc-core/Cargo.toml` + `src/lib.rs` | Trace context (`trace_id`, `task_id`, `worker_id`), typed `LcError`, structured JSON log formatter, `TimingSpan` helper, minimal safe YAML scalar/list reader for `config/profiles/*.yaml` metadata. |
| Create | `rust_daemon/crates/lc-sovereignty/Cargo.toml` + `src/lib.rs` | Pure-Rust **SHA-256** (FIPS 180-4, zero external crates, tested against NIST vectors), loopback/internal URL allowlist validator matching `config/policy.yaml` (`127.0.0.1`, `localhost`, `host.docker.internal`, `vllm-text`, `vllm-vl`, `ocr-gpu`, `postgres`), and `EgressCounter` (`external_calls == 0` guard). |
| Create | `rust_daemon/crates/lc-audit/Cargo.toml` + `src/lib.rs` | Tamper-evident SHA-256 **hash-chain** (`AuditRecord` with `seq`, `prev_hash`, `event_hash`, `trace_id`, `task_id`, `event_type`, `payload_json`), `AuditChain::append()`, `AuditChain::verify_all()`, and append-only JSONL file writer/loader. |
| Create | `rust_daemon/crates/lc-policy/Cargo.toml` + `src/lib.rs` | **Deny-first 6-stage policy evaluator** (`Hooks -> DENY -> ASK -> Role/Mode -> ALLOW -> Sandbox`) implementing exact roles (`admin`, `engineer`, `reviewer`), modes (`plan`, `request_review`, `sandbox_auto`, `reviewer`), and rules from `config/policy.yaml` (`deny_destructive_shell`, `deny_network_tools`, `deny_sensitive_paths`, `ask_*`, `allow_read_safe`). |

### Housekeeping (End of Stage 1)
| Action | Path | Purpose |
| :--- | :--- | :--- |
| Update | `VERSION` | Bump `0.1.0` → `0.2.0` |
| Update | `CHANGELOG.md` | Add `[0.2.0]` entry listing Stage 0 & Stage 1 additions |
| Update | `docs/VERSION_LEDGER.md` | Record commit hash, branch, and summary |
| Update | `docs/stages.md` | Check off Stage 0 and Stage 1 tracker items |

---

## 4. Detailed Step-by-Step Execution Sequence

### Phase A — Branch Checkpoint (Parent Agent)
1. Confirm working tree is clean (`git status --short`).
2. Ensure `docs/stages.md` and this plan are committed cleanly (either on `docs/stages-roadmap` merged to `main`, or continue cleanly into `feat/stage-0-1-contracts-and-rust-r1`).
3. Create branch: `git checkout -b feat/stage-0-1-contracts-and-rust-r1`.

### Phase B — Stage 0 Implementation (Parallel `low` + Parent)
1. **Create directory placeholders** (`config/templates/`, `docs/adrs/`, `testing/contracts/`, `testing/fixtures/`).
2. **Author `contracts/README.md`**, **`contracts/events/stream_event.schema.json`**, and **`contracts/workers/worker_rpc.schema.json`**:
   - Enforce `additionalProperties: false` on top-level envelopes so drift is caught immediately.
   - Require `trace_id`, `task_id`, `timestamp`, and `event` on every stream event.
   - Require `trace_id`, `task_id`, `worker`, `action`, `args` on worker requests, and `trace_id`, `task_id`, `status`, `qa_verified` on worker responses.
3. **Add `testing/contracts/test_contract_schemas.py`** (pure Python stdlib `unittest`) validating:
   - Both JSON schema files parse cleanly.
   - All 8 event types from `ARCHITECTURE.md` Section 16 are defined.
   - Worker enum covers `ocr`, `rag`, `deliverables`, `sandbox`.
4. **Update `docs/STRUCTURE.md`** to document `Structure 2+`.
5. **Run Stage 0 Gate:**
   ```bash
   python3 -m unittest discover -s testing/contracts -v
   python3 -m unittest discover -s testing/backend/unit -v
   python3 scripts/verify_no_secrets.py && python3 scripts/verify_no_egress.py
   ```

### Phase C — Stage 1 Implementation (`rust_daemon/` R1, Pure `std`)
Design each crate to be **small, readable, well-documented, and unit-tested independently**:

1. **`rust_daemon/Cargo.toml`:**
   - Workspace members: `crates/lc-core`, `crates/lc-sovereignty`, `crates/lc-audit`, `crates/lc-policy`.
   - Zero `[workspace.dependencies]` external crates.
2. **`lc-core` (`crates/lc-core/`):**
   - `TraceContext { trace_id, task_id, worker_id }`
   - `LcError` enum (`Config`, `SovereigntyViolation`, `AuditTampered`, `PolicyDenied`, `Io`, `InvalidInput`) with `Display` + `std::error::Error`
   - `format_log_json(...)` escaping JSON strings safely (zero deps)
   - `TimingSpan` measuring `elapsed_ms` via `std::time::Instant`
   - Lightweight config sanity helper reading key metadata from `config/profiles/*.yaml` (`profile_id`, `backend`, `swap_policy`, `max_concurrency`)
   - Unit tests: JSON escaping, error formatting, timing span, reading real `../config/profiles/metal-24gb.yaml`
3. **`lc-sovereignty` (`crates/lc-sovereignty/`):**
   - `sha256_hex(bytes: &[u8]) -> String` (standard FIPS 180-4 implementation; tested against NIST vectors `""`, `"abc"`, and multi-block strings)
   - `validate_local_url(url: &str, allowed_hosts: &[&str]) -> Result<(), SovereigntyError>`:
     - Allows only `http://` / `https://` / `ws://` / `wss://`
     - Extracts host cleanly (handles ports, IPv6 `[::1]`, trailing paths, userinfo rejection `http://127.0.0.1@evil.com`!)
     - Blocks every external domain/IP and credentials-in-URL tricks
   - `EgressCounter` tracking `allowed_local_calls`, `blocked_attempts`, and `external_calls` (with `assert_zero_egress()`)
   - Unit tests: NIST SHA-256 vectors, loopback/docker host allowlist, external domain block, userinfo-bypass block, IPv6 loopback, `EgressCounter` alert on non-zero external call
4. **`lc-audit` (`crates/lc-audit/`):**
   - Depends only on `lc-core` and `lc-sovereignty` (local workspace path deps)
   - `AuditRecord` storing `seq`, `timestamp_ms`, `trace_id`, `task_id`, `event_type`, `payload`, `prev_hash`, `event_hash`
   - `compute_event_hash(record)` deterministic SHA-256 over canonical fields
   - `AuditChain`: `append()`, `verify_all()` (detects altered payload, broken `prev_hash`, reordered/deleted line), `to_jsonl()` / `append_to_file()` / `load_and_verify_file()`
   - Unit tests: valid chain passes, single-byte payload tamper detected, deleted middle record detected, file roundtrip verify passes
5. **`lc-policy` (`crates/lc-policy/`):**
   - Depends only on `lc-core` (local workspace path dep)
   - Enums: `Role { Admin, Engineer, Reviewer }`, `PermissionMode { Plan, RequestReview, SandboxAuto, Reviewer }`, `Decision { Allow, Ask, Deny }`, `PolicyStage { Hooks, Deny, Ask, RoleMode, Allow, Sandbox }`
   - `ToolRequest { tool_name, command_or_args, target_path, target_exists, hook_trusted }`
   - `evaluate(role, mode, request) -> PolicyOutcome { decision, stage, rule_id, reason }`:
     1. **Hooks:** if `!hook_trusted` → `Deny` (`hook_trust_failed`)
     2. **DENY:** destructive shell (`rm -rf /`, `mkfs`, `dd if=`, fork bomb), network tools (`curl `, `wget `, `ssh `, `scp `, `nc `, `ncat `), sensitive paths (`/etc/`, `/root/`, `.env` except `.env.example`, `.pem`, `.key`)
     3. **ASK:** `shell.exec`, `python.exec` (outside `sandbox_auto`), overwrite/export deliverables (`docx.create_from_template`, `xlsx.build_workbook`, `fs.write` when `target_exists`)
     4. **Role/Mode:** lock `reviewer` to read/verify only; block writes/exec in `plan`; enforce `request_review` default; allow workspace draft & `--network none` calc in `sandbox_auto`
     5. **ALLOW:** read-safe tools (`fs.read`, `fs.search`, `kb.search`, `tools.load`, `skill.read`, `pdf.inspect`, `pdf.ocr_page`, `pid.tile_image`, `vision.analyze_tile`)
     6. **Default fail-closed:** unknown tool → `Ask` (or `Deny` in `plan`/`reviewer`)
   - Unit tests covering **every** rule, role, mode, `.env` vs `.env.example` edge case, and fail-closed default

### Phase D — Combined Verification & Release Checkpoint
Run all gates sequentially in one clean check:
```bash
# 1. Rust R1 workspace tests (offline, zero warnings)
cd rust_daemon && cargo test --offline && cd ..

# 2. Contract schema tests + existing Python unit tests
python3 -m unittest discover -s testing/contracts -v
python3 -m unittest discover -s testing/backend/unit -v

# 3. Sovereignty & secret scans
python3 scripts/verify_no_secrets.py
python3 scripts/verify_no_egress.py

# 4. Conventional commit check (before committing)
python3 scripts/verify_conventional_commit.py "feat(r1): add contracts schemas and pure-std rust_daemon core crates"
```

---

## 5. Parallel Subagent Allocation (Per `.agents/ROUTING.md`)

| Slice | Effort & Model | Owned Paths | Forbidden Paths |
| :--- | :--- | :--- | :--- |
| **Slice 1 (Stage 0)** | **`low`** (`flash`) | `contracts/**`, `config/templates/.gitkeep`, `docs/adrs/.gitkeep`, `testing/contracts/**`, `testing/fixtures/.gitkeep` | `rust_daemon/**`, `backend/**`, `config/*.yaml` |
| **Slice 2 (Stage 1a)** | **`medium`** (`inherit`) | `rust_daemon/Cargo.toml`, `rust_daemon/crates/lc-core/**`, `rust_daemon/crates/lc-sovereignty/**` | `contracts/**`, `backend/**`, `lc-audit/**`, `lc-policy/**` |
| **Slice 3 (Stage 1b)** | **`medium`** (`inherit`) | `rust_daemon/crates/lc-audit/**`, `rust_daemon/crates/lc-policy/**` *(runs right after `lc-core`/`lc-sovereignty` signatures are locked, or in parallel against agreed signatures)* | `contracts/**`, `backend/**`, `lc-core/**`, `lc-sovereignty/**` |
| **Integration (Parent)** | Parent agent | `docs/STRUCTURE.md`, `docs/stages.md`, `VERSION`, `CHANGELOG.md`, `docs/VERSION_LEDGER.md`, verification & commit | — |

---

## 6. Version & Rollback Plan

- **Branch:** `feat/stage-0-1-contracts-and-rust-r1`
- **Commit(s):**
  1. `docs(stages): add build roadmap and Stage 0/1 implementation plan`
  2. `feat(contracts): add stream-json and worker RPC schemas (Stage 0)`
  3. `feat(r1): add pure-std rust_daemon workspace with core, sovereignty, audit, and policy crates`
  4. `chore(release): bump version to 0.2.0 and update ledger`
- **Tag (after merge to `main`):** `git tag -a v0.2.0 -m "release(v0.2.0): Stage 0 contracts + Stage 1 Rust R1 pure-std kernel"`
- **Safe Rollback:** `git switch main` (nothing on `main` is rewritten or force-pushed; deleting the feature branch cleanly reverts everything).

---

## 7. Final Definition of Done (Stage 0 + Stage 1)

- [ ] `contracts/` JSON Schemas + `testing/contracts/test_contract_schemas.py` green.
- [ ] `rust_daemon/` builds & passes `cargo test --offline` across all 4 crates with **zero external dependencies** and **zero warnings**.
- [ ] Existing Python unit tests (`testing/backend/unit`) remain **7/7 green**.
- [ ] `verify_no_secrets.py` and `verify_no_egress.py` both return `OK`.
- [ ] `docs/STRUCTURE.md`, `docs/stages.md`, `VERSION` (`0.2.0`), `CHANGELOG.md`, and `docs/VERSION_LEDGER.md` updated.
- [ ] Clean `git status` on feature branch with Conventional Commits (no `--no-verify`).
