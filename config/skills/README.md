# Sovereign Skills Registry (`config/skills/`)

This directory holds progressive **`SKILL.md`** Standard Operating Procedure (SOP) playbooks loaded on demand by `skill_mcp` (`skill.read`) to keep local 16K–32K context windows lean.

## Authoring Rules

1. **One folder per skill:** Place each skill under `config/skills/<skill-name>/SKILL.md` (for example `config/skills/approval-note/SKILL.md` or `config/skills/pid-review/SKILL.md`).
2. **Frontmatter & concise scope:** Keep metadata (`name`, `description`, `default_role`, `required_tools`) at the top, followed by step-by-step SOP instructions and verification checks.
3. **Zero external dependencies:** Skills MUST NOT reference external URLs, CDNs, cloud APIs, or unapproved shell commands (`config/policy.yaml`).
4. **Progressive loading:** Only the skill name and one-line description are injected into the pinned system catalog; the full `SKILL.md` is loaded only when selected for a task.

## Hook & Script Trust (`.hook-trust`)

In accordance with `AGENTS.md` and `ARCHITECTURE.md` Section 1 & Section 5:

- Any helper script or recipe bundled alongside a skill MUST have its **SHA-256 checksum** recorded in the local trust manifest (`.hook-trust`) before execution.
- The Harness Loop verifies the SHA-256 digest during `PreTool` hooks and fails closed on mismatch or missing entries.
- Compute checksums locally with Python stdlib (`hashlib.sha256`) or `sha256sum` / `Get-FileHash -Algorithm SHA256`.
