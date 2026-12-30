"""Offline golden evaluation CLI for LocalCodex OCR & RAG pipelines (pure stdlib).

Usage:
    python testing/eval/golden_ocr_eval.py --mode offline
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import tempfile
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from backend.ocr.service import (  # noqa: E402
    _extract_equipment_tags,
    estimate_ocr_quality,
    should_escalate_to_vlm,
)
from backend.rag.service import chunk_document, dispatch_rag_action  # noqa: E402
from backend.rag.store import upsert_document  # noqa: E402
from backend.shared.ocr_constants import DEFAULT_QUALITY_THRESHOLD  # noqa: E402

DEFAULT_FIXTURES = Path(__file__).resolve().parent / "fixtures" / "synthetic_mrpl_eval.json"

DEFAULT_THRESHOLDS: dict[str, float] = {
    "cer_max": 0.05,
    "wer_max": 0.10,
    "tag_recall_min": 0.95,
    "tag_precision_min": 0.95,
    "table_header_retention_min": 1.0,
    "recall_at_5_min": 0.95,
    "abstention_accuracy_min": 1.0,
}


def _levenshtein(seq_a: list[str] | str, seq_b: list[str] | str) -> int:
    """Compute Levenshtein edit distance between two sequences using pure stdlib."""
    len_a, len_b = len(seq_a), len(seq_b)
    if len_a == 0:
        return len_b
    if len_b == 0:
        return len_a
    prev = list(range(len_b + 1))
    for i, item_a in enumerate(seq_a, start=1):
        curr = [i] + [0] * len_b
        for j, item_b in enumerate(seq_b, start=1):
            cost = 0 if item_a == item_b else 1
            curr[j] = min(
                prev[j] + 1,
                curr[j - 1] + 1,
                prev[j - 1] + cost,
            )
        prev = curr
    return prev[len_b]


def compute_cer(reference: str, hypothesis: str) -> float:
    """Character Error Rate (CER) clamped to >= 0.0."""
    if not reference:
        return 0.0 if not hypothesis else 1.0
    return _levenshtein(reference, hypothesis) / len(reference)


def compute_wer(reference: str, hypothesis: str) -> float:
    """Word Error Rate (WER) clamped to >= 0.0."""
    ref_words = reference.split()
    hyp_words = hypothesis.split()
    if not ref_words:
        return 0.0 if not hyp_words else 1.0
    return _levenshtein(ref_words, hyp_words) / len(ref_words)


def evaluate_offline(fixtures_path: Path, thresholds: dict[str, float]) -> dict[str, Any]:
    """Run deterministic offline OCR + RAG evaluation against synthetic fixtures."""
    data = json.loads(fixtures_path.read_text(encoding="utf-8"))
    pages: list[dict[str, Any]] = data["ocr_pages"]
    table_fixture: dict[str, Any] = data["table_fixture"]
    rag_queries: list[dict[str, Any]] = data["rag_queries"]

    cer_sum = 0.0
    wer_sum = 0.0
    tp = 0
    fp = 0
    fn = 0
    escalated_count = 0

    for page in pages:
        ref = str(page["ground_truth"])
        hyp = str(page["ocr_output"])
        cer_sum += compute_cer(ref, hyp)
        wer_sum += compute_wer(ref, hyp)

        expected_tags = set(page.get("expected_tags", []))
        detected_tags = set(_extract_equipment_tags(hyp))
        tp += len(expected_tags & detected_tags)
        fp += len(detected_tags - expected_tags)
        fn += len(expected_tags - detected_tags)

        quality = estimate_ocr_quality(hyp)
        if should_escalate_to_vlm(
            avg_confidence=quality,
            is_handwritten=bool(page.get("is_handwritten", False)),
            has_complex_table=bool(page.get("has_complex_table", False)),
            threshold=DEFAULT_QUALITY_THRESHOLD,
        ):
            escalated_count += 1

    num_pages = max(1, len(pages))
    cer = round(cer_sum / num_pages, 4)
    wer = round(wer_sum / num_pages, 4)
    tag_recall = round(tp / max(1, tp + fn), 4)
    tag_precision = round(tp / max(1, tp + fp), 4)
    escalation_rate = round(escalated_count / num_pages, 4)

    # Table header retention check using the real table-aware chunker.
    table_lines = [table_fixture["header"], table_fixture["separator"]]
    for idx in range(1, int(table_fixture["row_count"]) + 1):
        table_lines.append(f"| PSV-{200 + idx} | Refinery Line {idx} | {10 + idx}.5 | SS316 |")
    table_chunks = chunk_document(
        text="\n".join(table_lines),
        document_id=str(table_fixture["document_id"]),
        page_no=1,
        max_chars=int(table_fixture["max_chars"]),
        filename=str(table_fixture["filename"]),
    )
    target_token = str(table_fixture["target_row_token"])
    header = str(table_fixture["header"])
    target_chunks = [c for c in table_chunks if target_token in c["content"]]
    header_retained = sum(1 for c in target_chunks if header in c["content"])
    table_header_retention = round(
        header_retained / max(1, len(target_chunks)),
        4,
    ) if target_chunks else 0.0

    # Hybrid RAG Recall@5 and Abstention Accuracy on an isolated SQLite DB.
    old_embed = os.environ.get("LC_RAG_EMBED")
    os.environ["LC_RAG_EMBED"] = "0"
    try:
        with tempfile.TemporaryDirectory(prefix="lc_golden_eval_") as td:
            db_path = str(Path(td) / "eval_rag.db")
            for page in pages:
                doc_id = str(page["id"])
                text = str(page["ground_truth"])
                tags = list(page.get("expected_tags", []))
                upsert_document(
                    doc_id,
                    str(page["filename"]),
                    text,
                    [
                        {
                            "chunk_id": f"{doc_id}_p{page['page_no']}_c000",
                            "page_no": int(page["page_no"]),
                            "content": text,
                            "tags": tags,
                            "ocr_engine": "eval-fixture",
                            "ocr_quality": estimate_ocr_quality(text),
                            "route_tier": "digital",
                            "review_status": "auto_pass",
                        }
                    ],
                    embed=False,
                    db_path=db_path,
                )

            answerable_total = 0
            answerable_hits = 0
            unanswerable_total = 0
            abstention_hits = 0
            for q in rag_queries:
                res = dispatch_rag_action(
                    "hybrid_search",
                    {"query": str(q["query"]), "db_path": db_path, "top_k": 5},
                )
                if q.get("answerable"):
                    answerable_total += 1
                    hit_doc_ids = [h["document_id"] for h in res.get("hits", [])[:5]]
                    if q.get("expected_doc_id") in hit_doc_ids:
                        answerable_hits += 1
                else:
                    unanswerable_total += 1
                    if res.get("low_confidence") is True:
                        abstention_hits += 1
    finally:
        if old_embed is None:
            os.environ.pop("LC_RAG_EMBED", None)
        else:
            os.environ["LC_RAG_EMBED"] = old_embed

    recall_at_5 = round(answerable_hits / max(1, answerable_total), 4)
    abstention_accuracy = round(abstention_hits / max(1, unanswerable_total), 4)

    passed = (
        cer <= thresholds["cer_max"]
        and wer <= thresholds["wer_max"]
        and tag_recall >= thresholds["tag_recall_min"]
        and tag_precision >= thresholds["tag_precision_min"]
        and table_header_retention >= thresholds["table_header_retention_min"]
        and recall_at_5 >= thresholds["recall_at_5_min"]
        and abstention_accuracy >= thresholds["abstention_accuracy_min"]
    )

    return {
        "mode": "offline",
        "cer": cer,
        "wer": wer,
        "tag_recall": tag_recall,
        "tag_precision": tag_precision,
        "table_header_retention": table_header_retention,
        "recall_at_5": recall_at_5,
        "abstention_accuracy": abstention_accuracy,
        "escalation_rate": escalation_rate,
        "external_calls": 0,
        "passed": passed,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="LocalCodex offline OCR/RAG golden eval CLI.")
    parser.add_argument(
        "--mode",
        choices=("offline",),
        default="offline",
        help="Evaluation mode (zero-egress offline only).",
    )
    parser.add_argument(
        "--fixtures",
        type=Path,
        default=DEFAULT_FIXTURES,
        help="Path to synthetic evaluation fixture JSON.",
    )
    args = parser.parse_args(argv)

    result = evaluate_offline(args.fixtures, DEFAULT_THRESHOLDS)
    print(json.dumps(result, indent=2))
    return 0 if result["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
