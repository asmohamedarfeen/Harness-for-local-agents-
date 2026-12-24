"""Business logic for DOCX/XLSX deliverable creation and LibreOffice QA."""

from __future__ import annotations

import logging

from backend.deliverables.repository import DeliverableRepository
from backend.deliverables.schemas import (
    DeliverableArtifact,
    DeliverableRequest,
    QaVerificationReport,
)


class DeliverableService:
    """Coordinates template population, LibreOffice QA verification, and SHA-256 sealing."""

    def __init__(
        self,
        repository: DeliverableRepository,
        logger: logging.Logger | None = None,
    ) -> None:
        self._repository = repository
        self._logger = logger or logging.getLogger(__name__)

    def generate_deliverable(
        self,
        request: DeliverableRequest,
        trace_id: str | None = None,
    ) -> DeliverableArtifact:
        """Build a DOCX or live-formula XLSX deliverable in the artifact store."""
        self._logger.debug(
            "deliverables.generate_deliverable requested",
            extra={"trace_id": trace_id},
        )
        # TODO(M2): Implement python-docx and openpyxl generators with MRPL templates.
        raise NotImplementedError("TODO(M2): implement DOCX/XLSX deliverable generator")

    def verify_with_libreoffice(
        self,
        artifact_path: str,
        run_vlm_visual_qa: bool = False,
        trace_id: str | None = None,
    ) -> QaVerificationReport:
        """Convert to PDF via headless LibreOffice, check formulas, and render PNG previews."""
        self._logger.debug(
            "deliverables.verify_with_libreoffice requested",
            extra={"trace_id": trace_id},
        )
        # TODO(M2): Invoke sandboxed ocr-doc-worker LibreOffice + pdf2image QA loop.
        raise NotImplementedError("TODO(M2): implement LibreOffice QA verification")
