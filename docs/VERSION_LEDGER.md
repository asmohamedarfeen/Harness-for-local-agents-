# Version Ledger

Append-only audit ledger of commits and versions (maintained by the `PostCommit` hook per `AGENTS.md`).

| Commit | Date | Branch | Version | Summary |
| :--- | :--- | :--- | :--- | :--- |
| `8a65170` | 2026-12-24 | `main` | pre-`0.1.0` | docs: add agent governance, architecture, PRD, and problem statement |
| `b9513bd` | 2026-12-24 | `feature/scaffold-swarm-effort-router` | `0.1.0` | feat(scaffold): add modular structure, effort auto-router, and parallel swarm |
| `69d41de` | 2026-12-24 | `feature/scaffold-swarm-effort-router` | `0.1.0` | refactor(agents): move swarm effort auto-routing to .agents for coding agents |
| `f243291` | 2026-12-25 | `docs/stages-roadmap` | `0.1.0` | docs(stages): add build roadmap and Stage 0/1 implementation plan |
| `688ddf1` | 2026-12-25 | `feat/stage-0-1-contracts-and-rust-r1` | `0.2.0` | feat(contracts): add stream-json and worker RPC schemas (Stage 0) |
| `c948330` | 2026-12-25 | `feat/stage-0-1-contracts-and-rust-r1` | `0.2.0` | feat(r1): add pure-std rust_daemon workspace with core, sovereignty, audit, and policy crates |
| `4b14cb7` | 2026-12-25 | `feat/stage-2-daemon-router-agent` | `0.2.0` | docs(stage-2): add progress.1 log and Stage 2 implementation plan |
| `0757510` | 2026-12-25 | `feat/stage-2-daemon-router-agent` | `0.3.0` | feat(router): add lc-router with profile loader, role classifier, and VRAM swap lock |
| `be0882a` | 2026-12-25 | `feat/stage-2-daemon-router-agent` | `0.3.0` | feat(agent): add lc-agent loop engine, state machine, and 3-tier local compactor |
| `c056ad3` | 2026-12-25 | `feat/stage-2-daemon-router-agent` | `0.3.0` | feat(server): add lc-server loopback daemon with HMAC-SHA256 JWT, RBAC, and SSE |
| `aa2789a` | 2026-12-25 | `feat/stage-2-daemon-router-agent` | `0.3.0` | chore(release): bump version to 0.3.0 and update ledger |
| `a3831e2` | 2026-12-25 | `feat/stage-3-cli` | `0.3.0` | docs(stage-3): add progress.2 log and Stage 3 CLI plan |
| `a1fc4b3` | 2026-12-25 | `feat/stage-3-cli` | `0.4.0` | feat(cli): add pure-std lc-cli thin client for lc-server |
| `8f14e8b` | 2026-12-25 | `feat/stage-3-cli` | `0.4.0` | chore(release): bump version to 0.4.0 and update ledger |
| `e0096e0` | 2026-12-25 | `feat/stage-4-python-workers` | `0.4.0` | docs(stage-4): add progress.3 log and Stage 4 Python workers plan |
| `2871f52` | 2026-12-25 | `feat/stage-4-python-workers` | `0.5.0` | feat(workers): add ocr/tiler, rag RRF, sandbox runner, and OOXML deliverables |
| `2f4331e` | 2026-12-25 | `feat/stage-4-python-workers` | `0.5.0` | feat(rpc): add worker_runner.py and lc-server POST /api/workers/run bridge |
| `a47a243` | 2026-12-25 | `feat/stage-4-python-workers` | `0.5.0` | chore(release): bump version to 0.5.0 and update ledger |
| `fce219b` | 2026-12-25 | `feat/stage-5-web-ui` | `0.5.0` | docs(stage-5): add progress.4 log and lock Option A offline Web UI plan |
| `728bbc1` | 2026-12-25 | `feat/stage-5-web-ui` | `0.6.0` | feat(frontend): add zero-download offline ES-module workbench UI (Stage 5) |
| `79d34d8` | 2026-12-25 | `feat/stage-5-web-ui` | `0.6.0` | chore(release): bump version to 0.6.0 and update ledger |
| `c0dc849` | 2026-12-25 | `feat/stage-6-optimizer-lb` | `0.6.0` | docs(stage-6): add progress.5 log and Stage 6 optimizer/LB plan |
| `a658855` | 2026-12-25 | `feat/stage-6-optimizer-lb` | `1.0.0` | feat(balancer): add sticky APC routing, failover, and priority queue to lc-router |
| `34e791c` | 2026-12-25 | `feat/stage-6-optimizer-lb` | `1.0.0` | chore(deploy): add air-gapped compose profiles and local backup script |
| `dae3d4f` | 2026-12-25 | `feature/ui-overhaul` | `2.1.0` | feat(ui): archival instrument paper editorial overhaul (v2.1.0) |
| `997cc6a` | 2026-12-25 | `feature/ui-minimal-e2e` | `2.2.0` | feat(ui): layered light shell, carbon python ide & pro consoles (v2.2.0) |
| `9f9804c` | 2026-12-25 | `feature/ui-update` | `2.3.0` | feat(ui): add RunTracePanel and update WorkbenchPage |
| `4f83881` | 2026-12-25 | `feature/memory-management` | `2.4.0` | feat(memory): full-stack persistent memory, 3-tier compactor & drawer (v2.4.0) |
| `a6f7479` | 2026-12-27 | `main` | `4.0.0` | feat(kb): add native folder picker and agent-mode upgrades |
| `pending` | 2026-12-27 | `main` | `4.1.0` | feat(kb): PDF recovery, KB intelligence, analytics, retry engine & docs |
| `4dc52e0` | 2026-12-30 | `feature/production-ocr-pipeline` | `4.1.0` | docs(plans): add production ocr vision, 10-pipeline audit, and 4-wave swarm plan |
| `127f586` | 2026-12-30 | `feature/production-ocr-pipeline` | `4.1.0` | feat(ocr-foundation): wave 1 profiles, policy tiers, shared constants, fail-closed qa_verified |
| `6287f0d` | 2026-12-30 | `feature/production-ocr-pipeline` | `4.1.0` | feat(ocr-rag-daemon): wave 2 blob store, keep-best vlm, senior rag hardening, unlocked daemon |
| `d277d09` | 2026-12-30 | `feature/production-ocr-pipeline` | `4.2.0` | release(v4.2.0): wave 3 review UI, E2E/golden eval harness, and sovereignty gate |
| `d45aaba` | 2026-12-30 | `feature/rag-zero-silent-fallback` | `4.3.0` | release(v4.3.0): zero-silent-fallback RAG, live chat profile embed, reranker, citation verifier, health UI |
| `pending` | 2026-12-30 | `feature/rag-zero-silent-fallback` | `4.3.1` | fix(rag-ui): cold-start migration race, dynamic /api/health version, single-active-heavy VRAM caption |
