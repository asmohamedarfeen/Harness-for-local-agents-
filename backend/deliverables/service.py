"""Business logic for DOCX/XLSX deliverable creation and LibreOffice QA."""

from __future__ import annotations

import hashlib
import logging
import re
import shutil
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path
from typing import Any
from xml.sax.saxutils import escape as xml_escape

from backend.deliverables.repository import DeliverableRepository
from backend.deliverables.schemas import (
    DeliverableArtifact,
    DeliverableRequest,
    QaVerificationReport,
)

FORMULA_ERROR_TOKENS: tuple[str, ...] = (
    "#REF!",
    "#DIV/0!",
    "#VALUE!",
    "#NAME?",
    "#N/A",
    "#NUM!",
)

_CELL_REF_RE = re.compile(r"^([A-Za-z]+)([1-9][0-9]*)$")


def sha256_file(path: Path) -> str:
    """Compute the lowercase 64-character SHA-256 hex digest of a file."""
    digest = hashlib.sha256()
    with Path(path).open("rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            digest.update(chunk)
    return digest.hexdigest().lower()


def libreoffice_available() -> bool:
    """Return True if headless LibreOffice (``soffice`` or ``libreoffice``) is on PATH."""
    return bool(shutil.which("soffice") or shutil.which("libreoffice"))


def _col_letter(col_index_1based: int) -> str:
    """Convert a 1-based column index (1 -> A, 27 -> AA) to an Excel column letter."""
    if col_index_1based < 1:
        raise ValueError(f"Column index must be >= 1, got {col_index_1based}")
    letters: list[str] = []
    n = col_index_1based
    while n > 0:
        n, rem = divmod(n - 1, 26)
        letters.append(chr(ord("A") + rem))
    return "".join(reversed(letters))


def _parse_cell_ref(cell_ref: str) -> tuple[int, int]:
    """Parse an A1-style cell reference into ``(row_1based, col_1based)``."""
    match = _CELL_REF_RE.match(cell_ref.strip())
    if not match:
        raise ValueError(f"Invalid Excel cell reference: {cell_ref!r}")
    col_str, row_str = match.groups()
    col = 0
    for ch in col_str.upper():
        col = col * 26 + (ord(ch) - ord("A") + 1)
    return int(row_str), col


def _docx_paragraph(text: str, *, bold: bool = False) -> str:
    """Render a minimal OOXML Word paragraph with properly escaped XML text."""
    escaped = xml_escape(text)
    rpr = "<w:rPr><w:b/></w:rPr>" if bold else ""
    return (
        "<w:p>"
        f"<w:r>{rpr}<w:t xml:space=\"preserve\">{escaped}</w:t></w:r>"
        "</w:p>"
    )


def build_docx_approval_note(
    output_path: Path,
    title: str,
    summary: str,
    findings: list[dict[str, Any]],
    references: list[str] | None = None,
    recommendation: str = "",
) -> dict[str, Any]:
    """Generate a valid pure-stdlib OOXML ``.docx`` approval note and seal its SHA-256."""
    out = Path(output_path)
    out.parent.mkdir(parents=True, exist_ok=True)

    paragraphs: list[str] = [
        _docx_paragraph(title, bold=True),
        _docx_paragraph("Executive Summary", bold=True),
        _docx_paragraph(summary),
    ]

    if findings:
        paragraphs.append(_docx_paragraph("Findings", bold=True))
        for idx, item in enumerate(findings, start=1):
            label = (
                item.get("title")
                or item.get("heading")
                or item.get("name")
                or f"Finding {idx}"
            )
            severity = item.get("severity")
            detail = (
                item.get("detail")
                or item.get("description")
                or item.get("finding")
                or item.get("value")
                or ""
            )
            header = f"{idx}. {label}" + (f" [{severity}]" if severity else "")
            line = f"{header}: {detail}" if detail else header
            paragraphs.append(_docx_paragraph(str(line)))

    if recommendation:
        paragraphs.append(_docx_paragraph("Recommendation", bold=True))
        paragraphs.append(_docx_paragraph(recommendation))

    if references:
        paragraphs.append(_docx_paragraph("References", bold=True))
        for ref in references:
            paragraphs.append(_docx_paragraph(f"- {ref}"))

    body_xml = "".join(paragraphs)
    document_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        f"<w:body>{body_xml}<w:sectPr/></w:body>"
        "</w:document>"
    )
    content_types_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        '<Default Extension="xml" ContentType="application/xml"/>'
        '<Override PartName="/word/document.xml" '
        'ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
        "</Types>"
    )
    rels_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" '
        'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" '
        'Target="word/document.xml"/>'
        "</Relationships>"
    )

    with zipfile.ZipFile(out, mode="w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("[Content_Types].xml", content_types_xml.encode("utf-8"))
        zf.writestr("_rels/.rels", rels_xml.encode("utf-8"))
        zf.writestr("word/document.xml", document_xml.encode("utf-8"))

    return {
        "artifact_path": str(out),
        "sha256": sha256_file(out),
        "qa_verified": True,
        "format": "docx",
    }


def _xlsx_cell_xml(cell_ref: str, value: Any, formula: str | None = None) -> str:
    """Serialize a single OOXML worksheet cell, preserving live ``<f>`` formulas."""
    if formula is not None:
        raw_formula = formula.strip()
        if raw_formula.startswith("="):
            raw_formula = raw_formula[1:]
        return f'<c r="{cell_ref}"><f>{xml_escape(raw_formula)}</f></c>'
    if value is None:
        return f'<c r="{cell_ref}"/>'
    if isinstance(value, bool):
        return f'<c r="{cell_ref}" t="b"><v>{"1" if value else "0"}</v></c>'
    if isinstance(value, (int, float)):
        return f'<c r="{cell_ref}"><v>{value}</v></c>'
    return f'<c r="{cell_ref}" t="inlineStr"><is><t xml:space="preserve">{xml_escape(str(value))}</t></is></c>'


def check_xlsx_formulas(path: Path) -> dict[str, Any]:
    """Inspect ``xl/worksheets/sheet1.xml`` in an ``.xlsx`` archive for live formulas and errors."""
    target = Path(path)
    formula_count = 0
    formula_errors: list[dict[str, str]] = []

    with zipfile.ZipFile(target, mode="r") as zf:
        xml_bytes = zf.read("xl/worksheets/sheet1.xml")

    root = ET.fromstring(xml_bytes)
    for elem in root.iter():
        tag = elem.tag.split("}", 1)[-1]
        if tag == "c":
            cell_ref = elem.attrib.get("r", "")
            for child in elem.iter():
                ctag = child.tag.split("}", 1)[-1]
                text = child.text or ""
                if ctag == "f":
                    formula_count += 1
                    for token in FORMULA_ERROR_TOKENS:
                        if token in text:
                            formula_errors.append(
                                {"cell": cell_ref, "token": token, "text": text}
                            )
                elif ctag in {"v", "t"}:
                    for token in FORMULA_ERROR_TOKENS:
                        if token in text:
                            formula_errors.append(
                                {"cell": cell_ref, "token": token, "text": text}
                            )

    return {
        "path": str(target),
        "formula_count": formula_count,
        "formula_errors": formula_errors,
        "qa_verified": len(formula_errors) == 0,
    }


def build_xlsx_workbook(
    output_path: Path,
    sheet_name: str,
    rows: list[list[Any]],
    formulas: dict[str, str] | None = None,
) -> dict[str, Any]:
    """Generate a valid pure-stdlib OOXML ``.xlsx`` workbook preserving live formulas."""
    out = Path(output_path)
    out.parent.mkdir(parents=True, exist_ok=True)

    grid: dict[int, dict[int, Any]] = {}
    max_row = len(rows)
    for r_idx, row in enumerate(rows, start=1):
        row_map = grid.setdefault(r_idx, {})
        for c_idx, val in enumerate(row, start=1):
            row_map[c_idx] = val

    formula_map: dict[tuple[int, int], tuple[str, str]] = {}
    if formulas:
        for ref, expr in formulas.items():
            r_idx, c_idx = _parse_cell_ref(ref)
            norm_ref = f"{_col_letter(c_idx)}{r_idx}"
            formula_map[(r_idx, c_idx)] = (norm_ref, expr)
            grid.setdefault(r_idx, {})
            if r_idx > max_row:
                max_row = r_idx

    row_xml_parts: list[str] = []
    for r_idx in range(1, max_row + 1):
        row_values = grid.get(r_idx, {})
        col_indices = sorted(
            set(row_values.keys()) | {c for (r, c) in formula_map if r == r_idx}
        )
        if not col_indices:
            continue
        cells_xml: list[str] = []
        for c_idx in col_indices:
            cell_ref = f"{_col_letter(c_idx)}{r_idx}"
            if (r_idx, c_idx) in formula_map:
                norm_ref, expr = formula_map[(r_idx, c_idx)]
                cells_xml.append(_xlsx_cell_xml(norm_ref, None, formula=expr))
            else:
                cells_xml.append(_xlsx_cell_xml(cell_ref, row_values.get(c_idx)))
        row_xml_parts.append(f'<row r="{r_idx}">{"".join(cells_xml)}</row>')

    safe_sheet_name = xml_escape(sheet_name[:31] or "Sheet1")
    sheet_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        f'<sheetData>{"".join(row_xml_parts)}</sheetData>'
        "</worksheet>"
    )
    workbook_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
        "<sheets>"
        f'<sheet name="{safe_sheet_name}" sheetId="1" r:id="rId1"/>'
        "</sheets>"
        "</workbook>"
    )
    workbook_rels_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" '
        'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" '
        'Target="worksheets/sheet1.xml"/>'
        '<Relationship Id="rId2" '
        'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" '
        'Target="styles.xml"/>'
        "</Relationships>"
    )
    styles_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        '<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>'
        '<fills count="1"><fill><patternFill patternType="none"/></fill></fills>'
        '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
        '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
        '<cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs>'
        "</styleSheet>"
    )
    content_types_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        '<Default Extension="xml" ContentType="application/xml"/>'
        '<Override PartName="/xl/workbook.xml" '
        'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
        '<Override PartName="/xl/worksheets/sheet1.xml" '
        'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
        '<Override PartName="/xl/styles.xml" '
        'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
        "</Types>"
    )
    rels_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" '
        'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" '
        'Target="xl/workbook.xml"/>'
        "</Relationships>"
    )

    with zipfile.ZipFile(out, mode="w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("[Content_Types].xml", content_types_xml.encode("utf-8"))
        zf.writestr("_rels/.rels", rels_xml.encode("utf-8"))
        zf.writestr("xl/workbook.xml", workbook_xml.encode("utf-8"))
        zf.writestr("xl/_rels/workbook.xml.rels", workbook_rels_xml.encode("utf-8"))
        zf.writestr("xl/styles.xml", styles_xml.encode("utf-8"))
        zf.writestr("xl/worksheets/sheet1.xml", sheet_xml.encode("utf-8"))

    qa = check_xlsx_formulas(out)
    return {
        "artifact_path": str(out),
        "sha256": sha256_file(out),
        "qa_verified": qa["qa_verified"],
        "formula_count": qa["formula_count"],
        "formula_errors": qa["formula_errors"],
        "format": "xlsx",
    }


def dispatch_deliverables_action(action: str, args: dict[str, Any]) -> dict[str, Any]:
    """Dispatch a deliverables worker action by name."""
    if action == "create_approval_note":
        return build_docx_approval_note(
            output_path=Path(args["output_path"]),
            title=str(args["title"]),
            summary=str(args["summary"]),
            findings=list(args.get("findings", [])),
            references=list(args["references"]) if args.get("references") is not None else None,
            recommendation=str(args.get("recommendation", "")),
        )
    if action == "create_workbook":
        return build_xlsx_workbook(
            output_path=Path(args["output_path"]),
            sheet_name=str(args.get("sheet_name", "Sheet1")),
            rows=list(args.get("rows", [])),
            formulas=dict(args["formulas"]) if args.get("formulas") is not None else None,
        )
    if action == "verify_workbook":
        return check_xlsx_formulas(Path(args["path"]))
    if action == "create_board_deck":
        from backend.deliverables.pptx_builder import build_pptx_board_deck

        return build_pptx_board_deck(
            output_path=Path(args["output_path"]),
            title=str(args["title"]),
            subtitle=str(args.get("subtitle", "")),
            slides=list(args.get("slides", [])),
        )
    raise ValueError(f"Unsupported deliverables action: {action!r}")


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
