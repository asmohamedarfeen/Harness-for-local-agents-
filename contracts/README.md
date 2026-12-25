# LocalCodex Shared Contracts (`contracts/`)

This directory is the **single source of truth** for cross-language data contracts shared across:

- **Rust Control Plane** (`rust_daemon/`)
- **Python Specialist Workers** (`backend/`)
- **TypeScript Offline Web UI** (`frontend/`)

All schemas in this directory conform to **JSON Schema Draft 2020-12** (`https://json-schema.org/draft/2020-12/schema`). Any change to a contract here must be validated by `testing/contracts/test_contract_schemas.py` and mirrored across Rust, Python, and TypeScript consumers.

## Schemas

| File | Purpose |
| :--- | :--- |
| [events/stream_event.schema.json](./events/stream_event.schema.json) | Typed `stream-json` event envelope emitted by the Rust daemon over WebSocket/SSE (`/ws/tasks/{id}`) and consumed by `lc-cli` and the React Web UI. Covers the 8 event types (`model_selected`, `thought_delta`, `tool_call`, `permission_ask`, `tool_result`, `artifact_ready`, `egress_snapshot`, `task_completed`). |
| [workers/worker_rpc.schema.json](./workers/worker_rpc.schema.json) | Typed JSON RPC contract (`WorkerRequest` / `WorkerResponse`) between the Rust worker supervisor (`rust_daemon/`) and isolated Python specialist workers (`ocr`, `rag`, `deliverables`, `sandbox`). |
