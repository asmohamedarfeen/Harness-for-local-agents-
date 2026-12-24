# Database Layer (`db/`)

Local **PostgreSQL + `pgvector`** persistence and audit storage layout aligned with `ARCHITECTURE.md` Section 14.

- `migrations/` — Alembic schema migrations (users, sessions, tasks, tool_calls, artifacts, checkpoints, kb_documents, kb_chunks, hash-chained audit_events).
- `schema/` — Declarative SQL schema snapshots and `pgvector` HNSW / GIN index definitions.
- `seed/` — Initial RBAC roles (`admin`, `engineer`, `reviewer`) and air-gapped bootstrap seed scripts (credentials read from runtime environment only, never hardcoded).
