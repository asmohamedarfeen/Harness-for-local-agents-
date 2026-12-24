"""Data transfer objects for DOCX/XLSX generation and LibreOffice QA."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Literal

DeliverableKind = Literal["docx", "xlsx", "pdf"]


@dataclass(slots=True)
class DeliverableRequest:
    """Request to build a verified industrial deliverable from structured data."""

    task_id: str
    kind: DeliverableKind
    template_name: str
    output_filename: str
    structured_payload: dict[str, Any] = field(default_factory=dict)


@dataclass(slots=True)
class QaVerificationReport:
    """Result of headless LibreOffice render, formula check, and visual QA."""

    passed: bool
    page_count: int = 0
    formula_errors: list[str] = field(default_factory=list)
    preview_png_paths: list[str] = field(default_factory=list)
    notes: str = ""


@dataclass(slots=True)
class DeliverableArtifact:
    """Sealed artifact metadata stored in PostgreSQL ``artifacts`` table."""

    artifact_id: str
    task_id: str
    filename: str
    mime_type: str
    storage_path: str
    sha256_hash: str
    qa_verified: bool = False
