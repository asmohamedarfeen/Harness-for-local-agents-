"""Verified deliverable generation and LibreOffice QA module.

Generates MRPL ``.docx`` approval notes and live-formula ``.xlsx`` workbooks,
runs headless LibreOffice PDF/recalc + PNG render verification, and seals
outputs with SHA-256 hashes per ARCHITECTURE.md Section 12.
"""

from backend.deliverables.service import DeliverableService

__all__ = ["DeliverableService"]
