"""Unit tests for deterministic knowledge-base analytics and metadata extraction."""

from __future__ import annotations

from pathlib import Path

from backend.rag.analytics import analyze_knowledge_base
from backend.rag.service import dispatch_rag_action
from backend.rag.store import upsert_document


def _seed_doc(
    db_path: Path,
    doc_id: str,
    filename: str,
    source_path: str,
    content: str,
    *,
    classification: str = "internal",
    department: str = "insurance",
    allowed_roles: list[str] | None = None,
) -> None:
    chunks = [
        {
            "chunk_id": f"{doc_id}_p1_c000",
            "document_id": doc_id,
            "page_no": 1,
            "content": content,
            "tags": [],
        }
    ]
    upsert_document(
        doc_id,
        filename,
        content,
        chunks,
        embed=False,
        department=department,
        classification=classification,
        allowed_roles=allowed_roles,
        source_path=source_path,
        db_path=db_path,
    )


def test_category_counts_sum_strictly_to_total_and_classify_accurately(tmp_path: Path) -> None:
    db_path = tmp_path / "analytics.db"
    root = "/data/policies"

    _seed_doc(
        db_path,
        "doc-gpa",
        "OPG GPA 25-26 POLICY.pdf",
        f"{root}/OPG Power Generation/GPA Policy/OPG GPA 25-26 POLICY.pdf",
        "ICICI Lombard General Insurance. Group Personal Accident Policy. Policy No: 4012/2526/000123. Period: 01/04/2025 to 31/03/2026. Total Sum Insured: Rs. 50,00,000",
    )
    _seed_doc(
        db_path,
        "doc-gmc",
        "OG-24-1501-8403-00000155 PS - GITA - Base.PDF",
        f"{root}/OPG Power Generation/GMC Policy/2023 24/OG-24-1501-8403-00000155 PS - GITA - Base.PDF",
        "Bajaj Allianz General Insurance. Group Health Insurance Policy Schedule. Policy No: OG-24-1501-8403-00000155. Sum Insured: INR 3,00,000.",
    )
    _seed_doc(
        db_path,
        "doc-iar",
        "OPG IAR 2025 2026_0001.pdf",
        f"{root}/OPG Power Generation/IAR/OPG IAR 2025 2026_0001.pdf",
        "New India Assurance Company Ltd. Industrial All Risks Policy. Policy No: 71120011250100000456.",
    )
    _seed_doc(
        db_path,
        "doc-wc",
        "WC Policy - 2026 27.pdf",
        f"{root}/OPG Power Generation/WC Policy/WC Policy - 2026 27.pdf",
        "Employees Compensation Insurance Policy issued by Tata AIG General Insurance.",
    )
    _seed_doc(
        db_path,
        "doc-legal",
        "OPG - SLP Petition (30.07.2024).pdf",
        f"{root}/OPG Power Generation/Legal Dispute/OPG - SLP Petition (30.07.2024).pdf",
        "In the Supreme Court of India. Special Leave Petition filed by OPG Power Generation.",
    )
    _seed_doc(
        db_path,
        "doc-truck",
        "TN18CZ2405 - OPG POWER.pdf",
        f"{root}/OPG Power Generation/Vehicle - Trucks/2026-27/TN18CZ2405 - OPG POWER.pdf",
        "Commercial Vehicle Package Policy. Registration No TN18CZ2405. Insurer: HDFC ERGO General Insurance.",
    )

    result = analyze_knowledge_base(role="admin", db_path=db_path)

    assert result["total_documents"] == 6
    assert result["total_chunks"] == 6
    assert sum(c["doc_count"] for c in result["by_category"]) == result["total_documents"]
    assert sum(f["doc_count"] for f in result["by_folder"]) == result["total_documents"]
    assert sum(i["doc_count"] for i in result["by_insurer"]) == result["total_documents"]
    assert sum(f["doc_count"] for f in result["by_financial_year"]) == result["total_documents"]

    by_id = {d["id"]: d for d in result["documents"]}
    assert by_id["doc-gpa"]["category"] == "GPA (Group Personal Accident)"
    assert by_id["doc-gmc"]["category"] == "GMC (Group Medical Coverage)"
    assert by_id["doc-iar"]["category"] == "IAR (Industrial All Risks)"
    assert by_id["doc-wc"]["category"] == "WC (Workmen's Compensation)"
    assert by_id["doc-legal"]["category"] == "Legal Dispute"
    assert by_id["doc-truck"]["category"] == "Vehicle / Commercial Trucks"


def test_metadata_extraction_and_none_when_absent(tmp_path: Path) -> None:
    db_path = tmp_path / "meta.db"
    _seed_doc(
        db_path,
        "rich",
        "TN18CZ2405 - OPG POWER.pdf",
        "/tmp/kb/Vehicle/TN18CZ2405 - OPG POWER.pdf",
        "Insurer: ICICI Lombard General Insurance. Policy No: 3003/12345678/00/000. "
        "Period of Insurance: 01/04/2025 to 31/03/2026. Total Sum Insured: Rs. 25,00,000.",
    )
    _seed_doc(
        db_path,
        "sparse",
        "Policy Document 1.pdf",
        "/tmp/kb/Policy Document 1.pdf",
        "Generic scanned notes without insurer, policy number, dates, or insured sum.",
    )

    result = analyze_knowledge_base(role="admin", db_path=db_path)
    by_id = {d["id"]: d for d in result["documents"]}

    rich = by_id["rich"]
    assert rich["insurer"] == "ICICI Lombard"
    assert rich["policy_number"] == "3003/12345678/00/000"
    assert rich["vehicle_reg"] == "TN18CZ2405"
    assert rich["period"] == "01/04/2025 to 31/03/2026"
    assert rich["financial_year"] == "FY 2025-26"
    assert rich["sum_insured"] == "INR 25,00,000"

    sparse = by_id["sparse"]
    assert sparse["insurer"] is None
    assert sparse["policy_number"] is None
    assert sparse["vehicle_reg"] is None
    assert sparse["period"] is None
    assert sparse["financial_year"] == "Unspecified"
    assert sparse["sum_insured"] is None


def test_rbac_filters_restricted_documents_and_dispatch_action(tmp_path: Path) -> None:
    db_path = tmp_path / "rbac.db"
    _seed_doc(
        db_path,
        "pub",
        "Public Fire Policy.pdf",
        "/kb/Public Fire Policy.pdf",
        "Standard Fire Policy by United India Insurance.",
        classification="internal",
    )
    _seed_doc(
        db_path,
        "secret",
        "Restricted Legal Dispute.pdf",
        "/kb/Restricted Legal Dispute.pdf",
        "Confidential Supreme Court Special Leave Petition.",
        classification="restricted",
        allowed_roles=["admin"],
    )

    admin_res = dispatch_rag_action(
        "kb_analytics",
        {"user_role": "admin", "db_path": str(db_path)},
    )
    reviewer_res = dispatch_rag_action(
        "kb_analytics",
        {"user_role": "reviewer", "include_documents": False, "db_path": str(db_path)},
    )

    assert admin_res["total_documents"] == 2
    assert len(admin_res["documents"]) == 2

    assert reviewer_res["total_documents"] == 1
    assert reviewer_res["documents"] == []
    assert sum(c["doc_count"] for c in reviewer_res["by_category"]) == 1
    assert reviewer_res["by_category"][0]["category"] == "Fire / Port Stock"
