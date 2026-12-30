"""Pure-stdlib JSON-RPC worker runner for isolated LocalCodex Python workers.

Reads a single WorkerRequest JSON object from ``sys.stdin``, dispatches it to
the matching specialist worker (``ocr``, ``rag``, ``deliverables``, or
``sandbox``), writes a single-line WorkerResponse JSON object conforming to
``contracts/workers/worker_rpc.schema.json`` to ``sys.stdout``, and exits ``0``
on ``status == "ok"`` or ``1`` on ``status == "error"``.
"""

from __future__ import annotations

import json
import re
import sys
from collections.abc import Callable
from typing import Any

from backend.deliverables.service import dispatch_deliverables_action
from backend.ocr.service import dispatch_ocr_action
from backend.rag.service import dispatch_rag_action
from backend.sandbox.service import dispatch_sandbox_action

_SHA256_HEX_RE = re.compile(r"^[0-9a-f]{64}$")

_REQUIRED_KEYS: tuple[str, ...] = ("trace_id", "task_id", "worker", "action", "args")

_DISPATCHERS: dict[str, Callable[[str, dict[str, Any]], dict[str, Any]]] = {
    "ocr": dispatch_ocr_action,
    "rag": dispatch_rag_action,
    "deliverables": dispatch_deliverables_action,
    "sandbox": dispatch_sandbox_action,
}


def _safe_id(raw: Any, fallback: str = "unknown") -> str:
    """Return a non-empty string identifier suitable for WorkerResponse."""
    if isinstance(raw, str) and raw.strip():
        return raw.strip()
    return fallback


def _error_response(trace_id: str, task_id: str, message: str) -> dict[str, Any]:
    """Build a schema-compliant error WorkerResponse."""
    return {
        "trace_id": trace_id,
        "task_id": task_id,
        "status": "error",
        "qa_verified": False,
        "error": message,
    }


def handle_request(request: dict[str, Any]) -> dict[str, Any]:
    """Validate and dispatch a WorkerRequest dict, returning a WorkerResponse dict."""
    if not isinstance(request, dict):
        return _error_response("unknown", "unknown", "Request payload must be a JSON object")

    trace_id = _safe_id(request.get("trace_id"))
    task_id = _safe_id(request.get("task_id"))

    missing = [key for key in _REQUIRED_KEYS if key not in request]
    if missing:
        return _error_response(
            trace_id,
            task_id,
            f"Missing required field(s): {', '.join(missing)}",
        )

    for key in ("trace_id", "task_id", "worker", "action"):
        value = request.get(key)
        if not isinstance(value, str) or not value.strip():
            return _error_response(
                trace_id,
                task_id,
                f"Field '{key}' must be a non-empty string",
            )

    args = request.get("args")
    if not isinstance(args, dict):
        return _error_response(trace_id, task_id, "Field 'args' must be a JSON object")

    worker = request["worker"].strip()
    action = request["action"].strip()

    dispatcher = _DISPATCHERS.get(worker)
    if dispatcher is None:
        valid = ", ".join(sorted(_DISPATCHERS))
        return _error_response(
            trace_id,
            task_id,
            f"Unsupported worker '{worker}'; expected one of: {valid}",
        )

    try:
        result = dispatcher(action, args)
    except Exception as exc:  # noqa: BLE001 — return structured RPC error envelope
        return _error_response(trace_id, task_id, f"{type(exc).__name__}: {exc}")

    if not isinstance(result, dict):
        return _error_response(
            trace_id,
            task_id,
            f"Worker '{worker}' returned non-object result of type {type(result).__name__}",
        )

    raw_qa = result.get("qa_verified")
    default_qa = False if worker == "ocr" else True
    qa_verified = raw_qa if isinstance(raw_qa, bool) else default_qa

    response: dict[str, Any] = {
        "trace_id": trace_id,
        "task_id": task_id,
        "status": "ok",
        "qa_verified": qa_verified,
        "result": result,
    }

    artifact_path = result.get("artifact_path")
    if isinstance(artifact_path, str) and artifact_path.strip():
        response["artifact_path"] = artifact_path

    sha256_value = result.get("sha256")
    if isinstance(sha256_value, str) and _SHA256_HEX_RE.match(sha256_value):
        response["sha256"] = sha256_value

    return response


def main() -> int:
    """CLI entrypoint reading JSON from stdin and writing single-line JSON to stdout."""
    raw_input = sys.stdin.read()
    try:
        payload = json.loads(raw_input)
    except json.JSONDecodeError as exc:
        response = _error_response("unknown", "unknown", f"Invalid JSON input: {exc}")
    else:
        response = handle_request(payload)

    sys.stdout.write(json.dumps(response, separators=(",", ":")) + "\n")
    sys.stdout.flush()
    return 0 if response.get("status") == "ok" else 1


if __name__ == "__main__":
    raise SystemExit(main())
