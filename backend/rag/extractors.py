"""Pure-stdlib offline document extractors for RAG ingestion (PDF, XLSX, DOCX, text).

Zero third-party packages, zero network calls — safe for air-gapped deployments.
"""

from __future__ import annotations

import io
import logging
import re
import shutil
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET
import zipfile
import zlib
from pathlib import Path
from typing import Any

_LOGGER = logging.getLogger(__name__)
_ENCRYPTED_PDF_ERROR = "PDF is password-protected and cannot be opened without a password."

_PDF_STREAM_RE = re.compile(rb"stream\r?\n(.*?)\r?\nendstream", re.DOTALL)
_BT_ET_RE = re.compile(rb"BT\b(.*?)ET\b", re.DOTALL)
_TJ_ARRAY_RE = re.compile(rb"\[(.*?)\]\s*TJ", re.DOTALL)
_TJ_SINGLE_RE = re.compile(rb"(\((?:\\.|[^\\()])*\)|<[0-9A-Fa-f\s]+>)\s*(?:Tj|'|\" )")
_PDF_TOKEN_RE = re.compile(rb"\((?:\\.|[^\\()])*\)|<[0-9A-Fa-f\s]+>")


def _col_letters_to_index(ref: str) -> int:
    col = 0
    for ch in ref:
        if ch.isalpha():
            col = col * 26 + (ord(ch.upper()) - 64)
        else:
            break
    return max(0, col - 1)


def _strip_ns(tag: str) -> str:
    return tag.rsplit("}", 1)[-1] if "}" in tag else tag


def extract_xlsx_text(data: bytes) -> tuple[str, dict[str, Any]]:
    """Extract all worksheets of an OOXML ``.xlsx``/``.xlsm`` workbook as Markdown tables."""
    with zipfile.ZipFile(io.BytesIO(data), "r") as zf:
        names = set(zf.namelist())

        shared_strings: list[str] = []
        if "xl/sharedStrings.xml" in names:
            root = ET.fromstring(zf.read("xl/sharedStrings.xml"))
            for si in root:
                if _strip_ns(si.tag) != "si":
                    continue
                parts = [
                    elem.text or ""
                    for elem in si.iter()
                    if _strip_ns(elem.tag) == "t"
                ]
                shared_strings.append("".join(parts))

        sheet_names: dict[str, str] = {}
        if "xl/workbook.xml" in names:
            wb_root = ET.fromstring(zf.read("xl/workbook.xml"))
            idx = 1
            for elem in wb_root.iter():
                if _strip_ns(elem.tag) == "sheet":
                    sheet_names[f"sheet{idx}.xml"] = elem.attrib.get("name", f"Sheet {idx}")
                    idx += 1

        sheet_files = sorted(
            n for n in names if n.startswith("xl/worksheets/sheet") and n.endswith(".xml")
        )
        if not sheet_files:
            raise ValueError("No worksheets found inside .xlsx archive.")

        sections: list[str] = []
        total_rows = 0
        for sf in sheet_files:
            base = sf.rsplit("/", 1)[-1]
            title = sheet_names.get(base, base.removesuffix(".xml"))
            s_root = ET.fromstring(zf.read(sf))
            rows_out: list[list[str]] = []

            for elem in s_root.iter():
                if _strip_ns(elem.tag) != "row":
                    continue
                row_map: dict[int, str] = {}
                max_col = -1
                for cell in elem:
                    if _strip_ns(cell.tag) != "c":
                        continue
                    ref = cell.attrib.get("r", "")
                    c_idx = _col_letters_to_index(ref) if ref else (max_col + 1)
                    c_type = cell.attrib.get("t", "")
                    val_text = ""
                    formula_text = ""
                    for child in cell:
                        ctag = _strip_ns(child.tag)
                        if ctag == "v" and child.text is not None:
                            val_text = child.text
                        elif ctag == "f" and child.text is not None:
                            formula_text = child.text
                        elif ctag == "is":
                            val_text = "".join(
                                t.text or "" for t in child.iter() if _strip_ns(t.tag) == "t"
                            )

                    if c_type == "s" and val_text.isdigit():
                        idx_s = int(val_text)
                        rendered = shared_strings[idx_s] if idx_s < len(shared_strings) else val_text
                    elif c_type == "b":
                        rendered = "TRUE" if val_text == "1" else "FALSE"
                    elif val_text:
                        rendered = val_text
                    elif formula_text:
                        rendered = f"={formula_text}"
                    else:
                        rendered = ""

                    rendered = rendered.replace("\r\n", " ").replace("\n", " ").replace("|", "\\|").strip()
                    if rendered:
                        row_map[c_idx] = rendered
                        max_col = max(max_col, c_idx)

                if row_map:
                    rows_out.append([row_map.get(i, "") for i in range(max_col + 1)])

            if not rows_out:
                continue

            total_rows += len(rows_out)
            width = max(len(r) for r in rows_out)
            padded = [r + [""] * (width - len(r)) for r in rows_out]
            md_lines = [f"# Sheet: {title}", ""]
            md_lines.append("| " + " | ".join(padded[0]) + " |")
            md_lines.append("| " + " | ".join(["---"] * width) + " |")
            for r in padded[1:]:
                md_lines.append("| " + " | ".join(r) + " |")
            sections.append("\n".join(md_lines))

        text = "\n\n".join(sections).strip()
        if not text:
            raise ValueError("No non-empty cells found in .xlsx workbook.")
        return text, {"format": "xlsx", "sheets": len(sheet_files), "rows": total_rows}


def extract_docx_text(data: bytes) -> tuple[str, dict[str, Any]]:
    """Extract paragraphs and tables from an OOXML ``.docx`` file as Markdown."""
    with zipfile.ZipFile(io.BytesIO(data), "r") as zf:
        if "word/document.xml" not in zf.namelist():
            raise ValueError("Invalid .docx archive (missing word/document.xml).")
        root = ET.fromstring(zf.read("word/document.xml"))

    body = next((el for el in root.iter() if _strip_ns(el.tag) == "body"), root)
    blocks: list[str] = []
    for child in body:
        tag = _strip_ns(child.tag)
        if tag == "p":
            txt = "".join(el.text or "" for el in child.iter() if _strip_ns(el.tag) == "t").strip()
            if txt:
                blocks.append(txt)
        elif tag == "tbl":
            rows: list[list[str]] = []
            for tr in child:
                if _strip_ns(tr.tag) != "tr":
                    continue
                cells: list[str] = []
                for tc in tr:
                    if _strip_ns(tc.tag) != "tc":
                        continue
                    cell_txt = " ".join(
                        "".join(t.text or "" for t in p.iter() if _strip_ns(t.tag) == "t").strip()
                        for p in tc
                        if _strip_ns(p.tag) == "p"
                    ).replace("|", "\\|").strip()
                    cells.append(cell_txt)
                if any(cells):
                    rows.append(cells)
            if rows:
                width = max(len(r) for r in rows)
                padded = [r + [""] * (width - len(r)) for r in rows]
                md = [
                    "| " + " | ".join(padded[0]) + " |",
                    "| " + " | ".join(["---"] * width) + " |",
                    *("| " + " | ".join(r) + " |" for r in padded[1:]),
                ]
                blocks.append("\n".join(md))

    text = "\n\n".join(blocks).strip()
    if not text:
        raise ValueError("No readable text found inside .docx document.")
    return text, {"format": "docx", "blocks": len(blocks)}


def _decode_pdf_literal(raw: bytes) -> str:
    if raw.startswith(b"(") and raw.endswith(b")"):
        inner = raw[1:-1]
        out = bytearray()
        i = 0
        n = len(inner)
        while i < n:
            ch = inner[i]
            if ch == 0x5C and i + 1 < n:  # backslash escape
                nxt = inner[i + 1]
                escapes = {
                    ord("n"): 10,
                    ord("r"): 13,
                    ord("t"): 9,
                    ord("b"): 8,
                    ord("f"): 12,
                    ord("("): ord("("),
                    ord(")"): ord(")"),
                    ord("\\"): ord("\\"),
                }
                if nxt in escapes:
                    out.append(escapes[nxt])
                    i += 2
                    continue
                if nxt in (10, 13):
                    i += 2
                    continue
                if 0x30 <= nxt <= 0x37:
                    oct_digits = inner[i + 1 : i + 4]
                    m = re.match(rb"[0-7]{1,3}", oct_digits)
                    if m:
                        out.append(int(m.group(0), 8) & 0xFF)
                        i += 1 + len(m.group(0))
                        continue
            out.append(ch)
            i += 1
        try:
            return out.decode("utf-8")
        except UnicodeDecodeError:
            return out.decode("latin-1", errors="replace")

    if raw.startswith(b"<") and raw.endswith(b">"):
        hex_str = re.sub(rb"\s+", b"", raw[1:-1])
        if len(hex_str) % 2 == 1:
            hex_str += b"0"
        try:
            decoded = bytes.fromhex(hex_str.decode("ascii"))
        except ValueError:
            return ""
        if decoded.startswith(b"\xfe\xff"):
            return decoded[2:].decode("utf-16-be", errors="replace")
        return decoded.decode("latin-1", errors="replace")
    return ""


def _extract_text_from_pdf_stream(stream_bytes: bytes) -> str:
    lines: list[str] = []
    for bt_match in _BT_ET_RE.finditer(stream_bytes):
        block = bt_match.group(1)
        chunks: list[str] = []

        for tj_arr in _TJ_ARRAY_RE.finditer(block):
            arr_text = "".join(
                _decode_pdf_literal(tok.group(0))
                for tok in _PDF_TOKEN_RE.finditer(tj_arr.group(1))
            )
            if arr_text:
                chunks.append(arr_text)

        cleaned = _TJ_ARRAY_RE.sub(b"", block)
        for tj_single in _TJ_SINGLE_RE.finditer(cleaned):
            piece = _decode_pdf_literal(tj_single.group(1))
            if piece:
                chunks.append(piece)

        line = " ".join(c.strip() for c in chunks if c.strip())
        if line:
            lines.append(line)
    return "\n".join(lines)


def get_extract_engine(meta: dict[str, Any] | None) -> str:
    """Return the normalized extraction engine label from an extractor metadata dict."""
    if not isinstance(meta, dict):
        return "unknown"
    engine = meta.get("extract_engine") or meta.get("engine") or meta.get("format")
    return str(engine).strip() if engine else "unknown"


def extract_pdf_text(data: bytes) -> tuple[str, dict[str, Any]]:
    """Extract selectable text from a PDF offline.

    Per PDF spec §7.5.2, accepts a ``%PDF`` header anywhere in the first 1024
    bytes. Tries ``pymupdf``, ``pypdf``, ``pdftotext``, and finally a
    pure-stdlib FlateDecode stream extractor, preserving ``\\f`` page breaks
    across all tiers.
    """
    offset = data.find(b"%PDF", 0, 1024)
    if offset < 0:
        raise ValueError(
            "File is not a valid PDF document (missing %PDF header in first 1024 bytes)."
        )
    pdf_bytes = data[offset:]

    # 1. PyMuPDF (fitz)
    try:
        import fitz  # type: ignore[import-not-found]
    except ImportError:
        fitz = None

    if fitz is not None:
        if hasattr(fitz, "TOOLS") and hasattr(fitz.TOOLS, "mupdf_display_errors"):
            fitz.TOOLS.mupdf_display_errors(False)
        try:
            doc = fitz.open(stream=pdf_bytes, filetype="pdf")
        except ValueError:
            raise
        except Exception as exc:
            sys.stderr.write(f"[rag.extractors] pymupdf open failed, falling back: {exc}\n")
            doc = None
        if doc is not None:
            try:
                if doc.is_encrypted and not doc.authenticate(""):
                    raise ValueError(_ENCRYPTED_PDF_ERROR)
                if doc.needs_pass:
                    raise ValueError(_ENCRYPTED_PDF_ERROR)
                page_texts = [page.get_text("text").strip() for page in doc]
                text = "\f".join(page_texts)
                if text.replace("\f", "").strip():
                    return text, {
                        "format": "pdf",
                        "engine": "pymupdf",
                        "extract_engine": "pymupdf",
                        "degraded": False,
                        "pages": len(doc),
                    }
            finally:
                doc.close()

    # 2. pypdf
    try:
        from pypdf import PdfReader  # type: ignore[import-not-found]
    except ImportError:
        PdfReader = None

    if PdfReader is not None:
        try:
            reader = PdfReader(io.BytesIO(pdf_bytes))
        except Exception as exc:
            sys.stderr.write(f"[rag.extractors] pypdf open failed, falling back: {exc}\n")
            reader = None
        if reader is not None:
            if reader.is_encrypted:
                try:
                    decrypted = reader.decrypt("")
                except Exception as exc:
                    raise ValueError(_ENCRYPTED_PDF_ERROR) from exc
                if not decrypted:
                    raise ValueError(_ENCRYPTED_PDF_ERROR)
            try:
                page_texts = [(page.extract_text() or "").strip() for page in reader.pages]
                text = "\f".join(page_texts)
                if text.replace("\f", "").strip():
                    return text, {
                        "format": "pdf",
                        "engine": "pypdf",
                        "extract_engine": "pypdf",
                        "degraded": False,
                        "pages": len(reader.pages),
                    }
            except Exception as exc:
                sys.stderr.write(f"[rag.extractors] pypdf text extraction failed: {exc}\n")
                _LOGGER.debug("pypdf text extraction failed: %s", exc)

    # 3. pdftotext CLI
    pdftotext_path = shutil.which("pdftotext")
    if pdftotext_path:
        tmp_path: str | None = None
        try:
            with tempfile.NamedTemporaryFile(suffix=".pdf", delete=False) as tmp:
                tmp.write(pdf_bytes)
                tmp_path = tmp.name
            proc = subprocess.run(  # noqa: S603
                [pdftotext_path, "-layout", tmp_path, "-"],
                capture_output=True,
                text=True,
                timeout=60,
                check=False,
            )
            if proc.returncode == 0 and proc.stdout.replace("\f", "").strip():
                text = proc.stdout.strip()
                return text, {
                    "format": "pdf",
                    "engine": "pdftotext",
                    "extract_engine": "pdftotext",
                    "degraded": True,
                    "pages": text.count("\f") + 1,
                }
        except (OSError, subprocess.SubprocessError) as exc:
            sys.stderr.write(f"[rag.extractors] pdftotext fallback failed: {exc}\n")
        finally:
            if tmp_path:
                Path(tmp_path).unlink(missing_ok=True)

    # 4. Pure-stdlib FlateDecode stream fallback (join pages with \f)
    parts: list[str] = []
    streams_read = 0
    for m in _PDF_STREAM_RE.finditer(pdf_bytes):
        raw_stream = m.group(1)
        candidate = raw_stream
        try:
            candidate = zlib.decompress(raw_stream)
        except zlib.error as exc:
            sys.stderr.write(f"[rag.extractors] zlib stream decompress skipped: {exc}\n")
        if b"BT" in candidate and (b"Tj" in candidate or b"TJ" in candidate):
            streams_read += 1
            extracted = _extract_text_from_pdf_stream(candidate)
            if extracted.strip():
                parts.append(extracted.strip())

    text = "\f".join(parts).strip()
    if not text:
        raise ValueError(
            "No selectable text layer found in PDF (it may be scanned or image-only). "
            "Enable OCR fallback or use OCR Studio to extract scanned pages."
        )
    return text, {
        "format": "pdf",
        "engine": "stdlib",
        "extract_engine": "stdlib",
        "degraded": True,
        "pages": len(parts),
        "streams": streams_read,
    }


def extract_text_from_bytes(filename: str, data: bytes) -> tuple[str, dict[str, Any]]:
    """Dispatch extraction by filename extension (100% offline stdlib)."""
    ext = Path(filename).suffix.lower()
    if ext in (".xlsx", ".xlsm"):
        text, meta = extract_xlsx_text(data)
        meta.setdefault("extract_engine", "ooxml_xlsx")
        return text, meta
    if ext == ".xls":
        raise ValueError(
            "Legacy binary .xls is not supported offline. Re-save as .xlsx or .csv and re-upload."
        )
    if ext == ".docx":
        text, meta = extract_docx_text(data)
        meta.setdefault("extract_engine", "ooxml_docx")
        return text, meta
    if ext == ".pdf":
        return extract_pdf_text(data)

    text = data.decode("utf-8", errors="replace").strip()
    if not text:
        raise ValueError(f"File '{filename}' is empty or contains no readable text.")
    return text, {"format": ext.lstrip(".") or "txt", "extract_engine": "utf8_text"}
