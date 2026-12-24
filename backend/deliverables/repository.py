"""Repository protocol for generated deliverable artifact metadata."""

from __future__ import annotations

from typing import Protocol, runtime_checkable

from backend.deliverables.schemas import DeliverableArtifact


@runtime_checkable
class DeliverableRepository(Protocol):
    """Abstract persistence contract for ``artifacts`` metadata and local files.

    TODO(M2): Back with PostgreSQL ``artifacts`` table and local artifact store
    directory (with SHA-256 verification on download).
    """

    def save_artifact(self, artifact: DeliverableArtifact) -> DeliverableArtifact:
        """Persist sealed artifact metadata."""
        ...

    def get_artifact(self, artifact_id: str) -> DeliverableArtifact | None:
        """Fetch artifact metadata and storage path by ID."""
        ...
