"""Deterministic offline knowledge-base analytics and insurance policy metadata extraction."""

from __future__ import annotations

import os
import re
from collections import defaultdict
from pathlib import Path
from typing import Any

from backend.rag.store import (
    _build_doc_filter_sql,
    _managed_conn,
    _parse_allowed_roles,
    role_can_access,
)

_MAX_CHUNKS_PER_DOC = 6
_MAX_CHARS_PER_DOC = 15_000
_ROOT_FOLDER_LABEL = "Root (top-level)"

# Canonical insurer display names paired with ordered regex matchers.
_INSURER_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("ICICI Lombard", re.compile(r"\bicici[\s\-]*lombard\b", re.IGNORECASE)),
    ("New India Assurance", re.compile(r"\b(?:the\s+)?new\s+india\s+assurance\b|\bnew\s+india\b", re.IGNORECASE)),
    ("United India Insurance", re.compile(r"\bunited\s+india\s+insurance\b|\bunited\s+india\b", re.IGNORECASE)),
    ("National Insurance", re.compile(r"\bnational\s+insurance\s+(?:company|co\.?)\b", re.IGNORECASE)),
    ("Oriental Insurance", re.compile(r"\boriental\s+insurance\b", re.IGNORECASE)),
    ("Bajaj Allianz", re.compile(r"\bbajaj[\s\-]*allianz\b", re.IGNORECASE)),
    ("HDFC ERGO", re.compile(r"\bhdfc[\s\-]*ergo\b", re.IGNORECASE)),
    ("Tata AIG", re.compile(r"\btata[\s\-]*aig\b", re.IGNORECASE)),
    ("IFFCO Tokio", re.compile(r"\biffco[\s\-]*tokio\b|\biffco\b", re.IGNORECASE)),
    ("SBI General", re.compile(r"\bsbi[\s\-]*general\b", re.IGNORECASE)),
    ("Reliance General", re.compile(r"\breliance[\s\-]*general\b", re.IGNORECASE)),
    ("Star Health", re.compile(r"\bstar[\s\-]*health\b", re.IGNORECASE)),
    ("Care Health", re.compile(r"\bcare[\s\-]*health\b", re.IGNORECASE)),
    ("Niva Bupa", re.compile(r"\bniva[\s\-]*bupa\b", re.IGNORECASE)),
    ("Chola MS", re.compile(r"\bchola[\s\-]*ms\b|\bcholamandalam\b", re.IGNORECASE)),
    ("Future Generali", re.compile(r"\bfuture[\s\-]*generali\b", re.IGNORECASE)),
    ("Liberty General", re.compile(r"\bliberty[\s\-]*general\b", re.IGNORECASE)),
    ("Go Digit", re.compile(r"\bgo[\s\-]*digit\b|\bdigit[\s\-]*general\b", re.IGNORECASE)),
    ("Universal Sompo", re.compile(r"\buniversal[\s\-]*sompo\b", re.IGNORECASE)),
    ("Magma HDI", re.compile(r"\bmagma[\s\-]*hdi\b", re.IGNORECASE)),
    ("Royal Sundaram", re.compile(r"\broyal[\s\-]*sundaram\b", re.IGNORECASE)),
    ("Zurich Kotak", re.compile(r"\bzurich[\s\-]*kotak\b", re.IGNORECASE)),
    ("Kotak Mahindra", re.compile(r"\bkotak[\s\-]*mahindra(?:\s+general)?\b|\bkotak[\s\-]*general\b", re.IGNORECASE)),
    ("Raheja QBE", re.compile(r"\braheja[\s\-]*qbe\b", re.IGNORECASE)),
)

_VEHICLE_REG_RE = re.compile(r"\b([A-Z]{2}\s?\d{1,2}\s?[A-Z]{1,3}\s?\d{4})\b")
_POLICY_NO_RE = re.compile(
    r"(?:Policy\s*(?:No\.?|Number|#|ID)|Certificate\s*(?:No\.?|Number))[\s.:\-#]*([A-Z0-9][A-Z0-9\-/]{5,28})",
    re.IGNORECASE,
)
_POLICY_NO_STOPWORDS: frozenset[str] = frozenset(
    {
        "NUMBER",
        "SCHEDULE",
        "PERIOD",
        "DETAILS",
        "HOLDER",
        "INSURED",
        "PREMIUM",
        "ENDORSEMENT",
        "COVERAGE",
        "DOCUMENT",
        "CERTIFICATE",
        "EFFECTIVE",
        "EXPIRY",
        "ISSUED",
    }
)
_DATE_RANGE_NUMERIC_RE = re.compile(
    r"\b(\d{1,2}[/\-.]\d{1,2}[/\-.]\d{2,4})\s*(?:to|till|until|-|–)\s*(\d{1,2}[/\-.]\d{1,2}[/\-.]\d{2,4})\b",
    re.IGNORECASE,
)
_DATE_RANGE_TEXT_RE = re.compile(
    r"\b(\d{1,2}(?:st|nd|rd|th)?\s+[A-Za-z]{3,9}\s+\d{4})\s*(?:to|till|until|-|–)\s*(\d{1,2}(?:st|nd|rd|th)?\s+[A-Za-z]{3,9}\s+\d{4})\b",
    re.IGNORECASE,
)
_FY_RANGE_RE = re.compile(r"\b(202[0-9])\s*[\-\s/]\s*(202[0-9]|2[0-9]|3[0-9])\b")
_SUM_INSURED_RE = re.compile(
    r"(?:Total\s+)?(?:Sum\s+Insured|S\.I\.?)\s*(?:\([^)]{0,24}\))?\s*[:\-–]?\s*(?:(?:Rs\.?|INR|₹)\s*)([\d,]{4,18}(?:\.\d{1,2})?)",
    re.IGNORECASE,
)
_SUM_INSURED_STRICT_CURRENCY_RE = re.compile(
    r"(?:Total\s+)?(?:Sum\s+Insured|SI)\b.{0,40}?(?:Rs\.?|INR|₹)\s*([\d,]{4,18}(?:\.\d{1,2})?)",
    re.IGNORECASE,
)


def _compute_common_root(paths: list[str]) -> str:
    clean = [os.path.normpath(p) for p in paths if p and p.strip()]
    if not clean:
        return ""
    if len(clean) == 1:
        return os.path.dirname(clean[0])
    try:
        common = os.path.commonpath(clean)
    except ValueError:
        return ""
    # Guard against identical single path returned by commonpath.
    if common in set(clean):
        return os.path.dirname(common)
    return common


def _relative_folder(source_path: str, common_root: str) -> str:
    raw = (source_path or "").strip()
    if not raw:
        return _ROOT_FOLDER_LABEL
    parent = os.path.normpath(os.path.dirname(raw))
    if not parent or parent in {".", os.sep}:
        return _ROOT_FOLDER_LABEL
    if common_root:
        try:
            rel = os.path.relpath(parent, common_root)
        except ValueError:
            rel = parent
    else:
        rel = parent
    rel_norm = rel.replace("\\", "/").strip("/")
    if not rel_norm or rel_norm == ".":
        return _ROOT_FOLDER_LABEL
    return rel_norm


def _classify_document(filename: str, folder: str, text: str) -> str:
    """Classify a document into one mutually exclusive insurance/legal category."""
    meta = f"{folder} {filename}".lower()
    folder_l = folder.lower()
    fn_l = filename.lower()
    text_l = text[:6000].lower()

    # 1. Legal Dispute
    if (
        "legal dispute" in folder_l
        or "slp petition" in fn_l
        or "synopsis" in fn_l
        or "litigation" in meta
        or "arbitration" in meta
        or re.search(r"\bspecial\s+leave\s+petition\b|\bhigh\s+court\s+of\b|\bsupreme\s+court\s+of\s+india\b", text_l)
    ):
        return "Legal Dispute"

    # 2. Vehicle / Commercial Trucks
    if (
        "vehicle" in folder_l
        or "truck" in folder_l
        or "motor" in meta
        or _VEHICLE_REG_RE.search(filename.upper())
        or re.search(r"\bcommercial\s+vehicle\b|\bgoods\s+carrying\b|\bmotor\s+insurance\b|\bpackage\s+policy\s*-\s*commercial\b", text_l)
    ):
        return "Vehicle / Commercial Trucks"

    # 3. GPA (Group Personal Accident)
    if (
        re.search(r"\bgpa\b", meta)
        or "group personal accident" in meta
        or "group personal accident" in text_l
    ):
        return "GPA (Group Personal Accident)"

    # 4. GMC (Group Medical Coverage)
    if (
        re.search(r"\bgmc\b|\bghi\b", meta)
        or "group medical" in meta
        or "group health" in meta
        or "parental policy" in fn_l
        or "parents policy" in fn_l
        or "employee policy" in fn_l
        or re.search(r"\bgroup\s+(?:mediclaim|health\s+insurance|medical\s+coverage|hospitalization)\b", text_l)
    ):
        return "GMC (Group Medical Coverage)"

    # 5. WC (Workmen's Compensation)
    if (
        re.search(r"\bwc\b", meta)
        or "workmen" in meta
        or "employees compensation" in meta
        or "employee compensation" in meta
        or re.search(r"\bworkmen'?s\s+compensation\b|\bemployees'?\s+compensation\b", text_l)
    ):
        return "WC (Workmen's Compensation)"

    # 6. IAR (Industrial All Risks)
    if (
        re.search(r"\biar\b", meta)
        or "industrial all risk" in meta
        or "solar unit" in fn_l
        or re.search(r"\bindustrial\s+all\s+risks?\b", text_l)
    ):
        return "IAR (Industrial All Risks)"

    # 7. Marine
    if (
        "marine" in meta
        or "cargo" in meta
        or re.search(r"\bmarine\s+(?:cargo|open|specific|policy|transit|import|domestic)\b|\binland\s+transit\b", text_l)
    ):
        return "Marine"

    # 8. Fire / Port Stock
    if (
        "fire" in meta
        or "port stock" in folder_l
        or "burglary" in meta
        or re.search(r"\bblus\b", meta)
        or "coal" in meta
        or "ennore port" in folder_l
        or "paradip port" in folder_l
        or re.search(r"\bstandard\s+fire\b|\bbharat\s+(?:laghu|sookshma)\s+udyam\b|\bburglary\s+policy\b", text_l)
    ):
        return "Fire / Port Stock"

    # 9. EAR / CAR Engineering
    if (
        re.search(r"\bear\b|\bcar\b", meta)
        or "erection all risk" in meta
        or "contractor's all risk" in meta
        or "contractors all risk" in meta
        or re.search(r"\berection\s+all\s+risks?\b|\bcontractors'?\s+all\s+risks?\b", text_l)
    ):
        return "EAR / CAR Engineering"

    # 10. Jewellers Block
    if "jeweller" in meta or re.search(r"\bjeweller'?s\s+block\b", text_l):
        return "Jewellers Block"

    # 11. Liability / PI
    if (
        "liability" in meta
        or "liabiltiy" in meta
        or "professional indemnity" in meta
        or re.search(r"\b(?:public|product|commercial\s+general)\s+liability\b|\bprofessional\s+indemnity\b", text_l)
    ):
        return "Liability / PI"

    # 12. Personal / Family Health
    if (
        "health" in meta
        or "mediclaim" in meta
        or "floater" in meta
        or re.search(r"\b(?:star|care)\s+health\b|\bniva\s+bupa\b|\bfamily\s+health\b|\bindividual\s+health\b|\bmediclaim\b", text_l)
    ):
        return "Personal / Family Health"

    return "Other Insurance / General"


def _extract_insurer(filename: str, text: str) -> str | None:
    for name, pattern in _INSURER_PATTERNS:
        if pattern.search(filename):
            return name
    for name, pattern in _INSURER_PATTERNS:
        if pattern.search(text):
            return name
    return None


def _extract_policy_number(text: str) -> str | None:
    for match in _POLICY_NO_RE.finditer(text):
        candidate = match.group(1).strip(" .,:;-/")
        upper = candidate.upper()
        if not any(ch.isdigit() for ch in candidate):
            continue
        if upper in _POLICY_NO_STOPWORDS:
            continue
        # Reject pure FY labels like "2024-25" or "2025/26".
        if re.fullmatch(r"202[0-9][\-/]2[0-9]", candidate):
            continue
        return candidate
    return None


def _extract_vehicle_reg(filename: str, text: str) -> str | None:
    fn_match = _VEHICLE_REG_RE.search(filename.upper())
    if fn_match:
        return re.sub(r"\s+", "", fn_match.group(1).upper())
    txt_match = _VEHICLE_REG_RE.search(text.upper())
    if txt_match:
        return re.sub(r"\s+", "", txt_match.group(1).upper())
    return None


def _extract_period(filename: str, folder: str, text: str) -> str | None:
    for source in (filename, text):
        m = _DATE_RANGE_TEXT_RE.search(source)
        if m:
            return f"{m.group(1).strip()} to {m.group(2).strip()}"
    for source in (text, filename):
        m = _DATE_RANGE_NUMERIC_RE.search(source)
        if m:
            return f"{m.group(1).strip()} to {m.group(2).strip()}"
    fy = _extract_financial_year(filename, folder, None, text)
    if fy != "Unspecified":
        return fy.replace("FY ", "")
    return None


def _normalize_fy(start_year: str, end_part: str) -> str | None:
    try:
        y1 = int(start_year)
    except ValueError:
        return None
    if len(end_part) == 4:
        y2 = int(end_part) % 100
    else:
        y2 = int(end_part)
    # Valid consecutive FY only (e.g., 2024-25, 2025-26, 2026-27).
    if (y1 + 1) % 100 == y2 and 2020 <= y1 <= 2035:
        return f"FY {y1}-{y2:02d}"
    return None


def _extract_financial_year(
    filename: str,
    folder: str,
    period: str | None,
    text: str,
) -> str:
    for source in (folder, filename, period or "", text[:3000]):
        if not source:
            continue
        for m in _FY_RANGE_RE.finditer(source):
            norm = _normalize_fy(m.group(1), m.group(2))
            if norm:
                return norm
    # Fallback: parse ending year from text date ranges like "5th July 2025 to 4th July 2026"
    if period:
        years = [int(y) for y in re.findall(r"\b(202[0-9]|203[0-5])\b", period)]
        if len(years) >= 2 and years[1] == years[0] + 1:
            return f"FY {years[0]}-{years[1] % 100:02d}"
    return "Unspecified"


def _extract_sum_insured(text: str) -> str | None:
    for pattern in (_SUM_INSURED_RE, _SUM_INSURED_STRICT_CURRENCY_RE):
        m = pattern.search(text)
        if m:
            raw_amt = m.group(1).strip()
            digits_only = raw_amt.replace(",", "").split(".")[0]
            if len(digits_only) >= 4:
                return f"INR {raw_amt}"
    return None


def _scan_unindexed_zips(common_root: str) -> list[dict[str, Any]]:
    if not common_root:
        return []
    root_path = Path(common_root)
    if not root_path.exists() or not root_path.is_dir():
        return []
    warnings: list[dict[str, Any]] = []
    for dirpath, _dirnames, filenames in os.walk(root_path):
        for fname in sorted(filenames):
            if not fname.lower().endswith(".zip"):
                continue
            full = Path(dirpath) / fname
            try:
                rel = os.path.relpath(str(full), str(root_path)).replace("\\", "/")
                size = full.stat().st_size
            except OSError:
                continue
            warnings.append(
                {
                    "path": rel,
                    "filename": fname,
                    "size_bytes": size,
                }
            )
    warnings.sort(key=lambda item: item["path"].lower())
    return warnings


def _build_summary_text(
    *,
    total_documents: int,
    total_chunks: int,
    by_category: list[dict[str, Any]],
    by_insurer: list[dict[str, Any]],
    by_financial_year: list[dict[str, Any]],
    unindexed_zip_warnings: list[dict[str, Any]],
) -> str:
    if total_documents == 0:
        return "Knowledge base contains 0 accessible documents (0 chunks)."

    top_cats = ", ".join(f"{c['category']}: {c['doc_count']}" for c in by_category[:6])
    top_ins = ", ".join(f"{i['insurer']}: {i['doc_count']}" for i in by_insurer[:5]) or "None identified"
    fy_line = ", ".join(f"{f['financial_year']}: {f['doc_count']}" for f in by_financial_year[:5])
    zip_note = (
        f" Unindexed .zip archives detected: {len(unindexed_zip_warnings)}."
        if unindexed_zip_warnings
        else ""
    )
    return (
        f"Knowledge base analytics across {total_documents} exact documents "
        f"({total_chunks} chunks). Categories: {top_cats}. "
        f"Top insurers: {top_ins}. Financial years: {fy_line}.{zip_note}"
    )


def analyze_knowledge_base(
    *,
    role: str = "admin",
    department: str | None = None,
    include_documents: bool = True,
    db_path: str | Path | None = None,
) -> dict[str, Any]:
    """Compute exact, deterministic RBAC-filtered analytics across every KB document."""
    where_sql, params = _build_doc_filter_sql(
        alias="d",
        role=role,
        department=department,
    )
    doc_sql = (
        "SELECT d.id, d.filename, d.size_bytes, d.chunk_count, d.doc_type, "
        "d.department, d.classification, d.allowed_roles_json, d.source_path "
        f"FROM documents d WHERE {where_sql} "
        "ORDER BY d.source_path ASC, d.filename ASC"
    )

    with _managed_conn(db_path) as conn:
        rows = conn.execute(doc_sql, params).fetchall()

        accessible_rows = []
        for row in rows:
            allowed_roles = _parse_allowed_roles(row["allowed_roles_json"])
            if role_can_access(role, str(row["classification"]), allowed_roles):
                accessible_rows.append(row)

        doc_ids = [str(r["id"]) for r in accessible_rows]
        chunks_by_doc: dict[str, list[str]] = defaultdict(list)
        if doc_ids:
            # Batch-fetch first N chunks per document in document order using SQLite window function.
            batch_size = 400
            for start in range(0, len(doc_ids), batch_size):
                batch_ids = doc_ids[start : start + batch_size]
                ph = ",".join("?" for _ in batch_ids)
                chunk_rows = conn.execute(
                    f"""
                    SELECT document_id, content FROM (
                        SELECT document_id, content,
                               ROW_NUMBER() OVER (PARTITION BY document_id ORDER BY chunk_id ASC) AS rn
                        FROM document_chunks
                        WHERE document_id IN ({ph})
                    ) WHERE rn <= ?
                    ORDER BY document_id ASC, rn ASC
                    """,
                    [*batch_ids, _MAX_CHUNKS_PER_DOC],
                ).fetchall()
                for cr in chunk_rows:
                    chunks_by_doc[str(cr["document_id"])].append(str(cr["content"] or ""))

    source_paths = [str(r["source_path"] or "") for r in accessible_rows if r["source_path"]]
    common_root = _compute_common_root(source_paths)

    cat_stats: dict[str, dict[str, Any]] = {}
    folder_stats: dict[str, dict[str, Any]] = {}
    insurer_counts: dict[str, int] = defaultdict(int)
    fy_counts: dict[str, int] = defaultdict(int)
    documents_out: list[dict[str, Any]] = []
    total_chunks = 0

    for row in accessible_rows:
        doc_id = str(row["id"])
        filename = str(row["filename"])
        chunk_count = int(row["chunk_count"])
        total_chunks += chunk_count
        folder = _relative_folder(str(row["source_path"] or ""), common_root)
        combined_text = "\n".join(chunks_by_doc.get(doc_id, []))[:_MAX_CHARS_PER_DOC]

        category = _classify_document(filename, folder, combined_text)
        insurer = _extract_insurer(filename, combined_text)
        policy_number = _extract_policy_number(combined_text)
        vehicle_reg = _extract_vehicle_reg(filename, combined_text)
        period = _extract_period(filename, folder, combined_text)
        financial_year = _extract_financial_year(filename, folder, period, combined_text)
        sum_insured = _extract_sum_insured(combined_text)

        c_entry = cat_stats.setdefault(
            category,
            {"category": category, "doc_count": 0, "chunk_count": 0, "sample_files": []},
        )
        c_entry["doc_count"] += 1
        c_entry["chunk_count"] += chunk_count
        if len(c_entry["sample_files"]) < 5:
            c_entry["sample_files"].append(filename)

        f_entry = folder_stats.setdefault(
            folder,
            {"folder": folder, "doc_count": 0, "chunk_count": 0, "sample_files": []},
        )
        f_entry["doc_count"] += 1
        f_entry["chunk_count"] += chunk_count
        if len(f_entry["sample_files"]) < 5:
            f_entry["sample_files"].append(filename)

        insurer_counts[insurer or "Unspecified"] += 1
        fy_counts[financial_year] += 1

        if include_documents:
            documents_out.append(
                {
                    "id": doc_id,
                    "filename": filename,
                    "folder": folder,
                    "category": category,
                    "insurer": insurer,
                    "policy_number": policy_number,
                    "vehicle_reg": vehicle_reg,
                    "period": period,
                    "financial_year": financial_year,
                    "sum_insured": sum_insured,
                    "chunk_count": chunk_count,
                }
            )

    by_category = sorted(
        cat_stats.values(),
        key=lambda item: (-item["doc_count"], item["category"].lower()),
    )
    by_folder = sorted(
        folder_stats.values(),
        key=lambda item: (-item["doc_count"], item["folder"].lower()),
    )
    by_insurer = [
        {"insurer": name, "doc_count": count}
        for name, count in sorted(
            insurer_counts.items(),
            key=lambda pair: (-pair[1], pair[0].lower()),
        )
    ]
    by_financial_year = [
        {"financial_year": fy, "doc_count": count}
        for fy, count in sorted(
            fy_counts.items(),
            key=lambda pair: (pair[0] == "Unspecified", -pair[1], pair[0]),
        )
    ]
    unindexed_zip_warnings = _scan_unindexed_zips(common_root)
    total_documents = len(accessible_rows)

    summary_text = _build_summary_text(
        total_documents=total_documents,
        total_chunks=total_chunks,
        by_category=by_category,
        by_insurer=by_insurer,
        by_financial_year=by_financial_year,
        unindexed_zip_warnings=unindexed_zip_warnings,
    )

    return {
        "total_documents": total_documents,
        "total_chunks": total_chunks,
        "by_category": by_category,
        "by_folder": by_folder,
        "by_insurer": by_insurer,
        "by_financial_year": by_financial_year,
        "unindexed_zip_warnings": unindexed_zip_warnings,
        "documents": documents_out,
        "summary_text": summary_text,
    }
