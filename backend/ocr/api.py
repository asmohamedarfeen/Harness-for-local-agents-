"""Route contract metadata for offline OCR and P&ID tiling endpoints."""

from __future__ import annotations

ROUTE_PREFIX = "/api/ocr"

ROUTES: list[dict[str, str]] = [
    {
        "method": "POST",
        "path": f"{ROUTE_PREFIX}/inspect",
        "handler": "OcrService.inspect_document",
        "summary": "Run offline Docling/PaddleOCR/VLM extraction on PDF or image.",
    },
    {
        "method": "POST",
        "path": f"{ROUTE_PREFIX}/pid-tile",
        "handler": "OcrService.build_pid_tiles",
        "summary": "Generate overlapping 1024x1024 P&ID tiles and extract instrument tags.",
    },
    {
        "method": "GET",
        "path": f"{ROUTE_PREFIX}/jobs/{{job_id}}",
        "handler": "OcrService.get_job_status",
        "summary": "Poll or inspect PostgreSQL-queued OCR/VLM background job status.",
    },
]
