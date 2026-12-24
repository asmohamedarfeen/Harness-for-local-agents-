"""Multimodal OCR, streaming PDF rasterization, and P&ID tiling module.

Implements offline document inspection (`Docling`/`PyMuPDF`), local OCR
(`PaddleOCR`/`Tesseract`), overlapping P&ID tiling (`1024x1024`, 15% overlap),
and low-confidence VLM fallback per ARCHITECTURE.md Section 11.
"""

from backend.ocr.service import OcrService

__all__ = ["OcrService"]
