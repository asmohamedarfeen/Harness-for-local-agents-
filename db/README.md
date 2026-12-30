# Database Layer (`db/`)

Local **PostgreSQL + `pgvector`** persistence and audit storage layout aligned with `ARCHITECTURE.md` Section 14.

- `migrations/` — Alembic schema migrations (users, sessions, tasks, tool_calls, artifacts, checkpoints, kb_documents, kb_chunks, hash-chained audit_events).
- `schema/` — Declarative SQL schema snapshots and `pgvector` HNSW / GIN index definitions.
- `seed/` — Initial RBAC roles (`admin`, `engineer`, `reviewer`) and air-gapped bootstrap seed scripts (credentials read from runtime environment only, never hardcoded).

## Embedding Dimension Migration (`768` → `1024`)

`schema/pgvector_v1.sql` defaults to `vector(768)` for Ollama profiles (`metal-24gb`, `cuda-8gb` using `nomic-embed-text`). For CUDA deployments (`cuda-24gb`, `cuda-48gb`, `cuda-80gb`) using `BAAI/bge-m3` (`1024` dimensions), run the following migration after recreating/backfilling embeddings:

```sql
DROP INDEX IF EXISTS idx_chunks_embedding_hnsw;

ALTER TABLE document_chunks
    ALTER COLUMN embedding_model SET DEFAULT 'BAAI/bge-m3',
    ALTER COLUMN embedding_dim SET DEFAULT 1024,
    ALTER COLUMN embedding TYPE vector(1024) USING NULL;

CREATE INDEX idx_chunks_embedding_hnsw
    ON document_chunks USING hnsw (embedding vector_cosine_ops);
```

Re-run embedding backfill afterward so all chunks match `(embedding_model, embedding_dim)`.
