"""Unit tests for Stage 4 Slice 1: offline OCR tiler/routing and RAG chunking/RRF."""

from __future__ import annotations

import base64
import os
import sys
import tempfile
import types
import unittest
import urllib.error
from pathlib import Path
from unittest import mock

from backend.ocr.service import (
    OcrService,
    convert_heic_to_png_bytes,
    dispatch_ocr_action,
    estimate_ocr_quality,
    should_escalate_to_vlm,
    validate_upload_header,
)
from backend.ocr.tiler import (
    TagDetection,
    compute_overlapping_tiles,
    deduplicate_tags,
)
from backend.rag.service import (
    bm25_scores,
    chunk_document,
    cosine_similarity,
    dispatch_rag_action,
    reciprocal_rank_fusion,
)


class OcrTilerTests(unittest.TestCase):
    def test_overlapping_tiles_cover_full_image_with_no_gaps(self) -> None:
        width, height = 2500, 1800
        tiles = compute_overlapping_tiles(width, height, tile_size=1024, overlap_ratio=0.15)
        self.assertGreater(len(tiles), 1)

        # Every tile stays inside image bounds.
        for tile in tiles:
            self.assertGreaterEqual(tile.x, 0)
            self.assertGreaterEqual(tile.y, 0)
            self.assertLessEqual(tile.x + tile.width, width)
            self.assertLessEqual(tile.y + tile.height, height)

        # Verify contiguous coverage across X and Y axes.
        x_intervals = sorted((t.x, t.x + t.width) for t in tiles)
        covered_x = 0
        for start, end in x_intervals:
            self.assertLessEqual(start, covered_x, f"Gap in X before {start}")
            covered_x = max(covered_x, end)
        self.assertEqual(covered_x, width)

        y_intervals = sorted((t.y, t.y + t.height) for t in tiles)
        covered_y = 0
        for start, end in y_intervals:
            self.assertLessEqual(start, covered_y, f"Gap in Y before {start}")
            covered_y = max(covered_y, end)
        self.assertEqual(covered_y, height)

    def test_small_image_returns_single_tile(self) -> None:
        tiles = compute_overlapping_tiles(640, 480, tile_size=1024, overlap_ratio=0.15)
        self.assertEqual(len(tiles), 1)
        self.assertEqual(tiles[0].x, 0)
        self.assertEqual(tiles[0].y, 0)
        self.assertEqual(tiles[0].width, 640)
        self.assertEqual(tiles[0].height, 480)

    def test_invalid_dimensions_and_overlap_rejected(self) -> None:
        with self.assertRaises(ValueError):
            compute_overlapping_tiles(0, 100)
        with self.assertRaises(ValueError):
            compute_overlapping_tiles(100, -1)
        with self.assertRaises(ValueError):
            compute_overlapping_tiles(100, 100, tile_size=0)
        with self.assertRaises(ValueError):
            compute_overlapping_tiles(100, 100, overlap_ratio=1.0)
        with self.assertRaises(ValueError):
            compute_overlapping_tiles(100, 100, overlap_ratio=-0.1)

    def test_deduplicate_tags_keeps_best_confidence_and_provenance(self) -> None:
        detections = [
            TagDetection(tag="pt-101", tile_id="r00_c01", x=100, y=200, confidence=0.72),
            TagDetection(tag="PT-101", tile_id="r00_c00", x=102, y=199, confidence=0.94),
            TagDetection(tag="FCV-204", tile_id="r01_c00", x=400, y=500, confidence=0.88),
            TagDetection(tag="  ", tile_id="r00_c00", x=0, y=0, confidence=0.99),
        ]
        result = deduplicate_tags(detections)
        self.assertEqual(len(result), 2)

        fcv, pt = result[0], result[1]
        self.assertEqual(fcv["tag"], "FCV-204")
        self.assertEqual(fcv["tile_ids"], ["r01_c00"])

        self.assertEqual(pt["tag"], "PT-101")
        self.assertAlmostEqual(pt["confidence"], 0.94)
        self.assertEqual(pt["tile_id"], "r00_c00")
        self.assertEqual(pt["tile_ids"], ["r00_c00", "r00_c01"])


class OcrServiceTests(unittest.TestCase):
    def test_validate_upload_header_supported_types(self) -> None:
        self.assertEqual(validate_upload_header(b"%PDF-1.7\n...", "sop.pdf"), "application/pdf")
        self.assertEqual(validate_upload_header(b"\x89PNG\r\n\x1a\n...", "pid.png"), "image/png")
        self.assertEqual(validate_upload_header(b"\xff\xd8\xff\xe0...", "scan.jpg"), "image/jpeg")
        self.assertEqual(validate_upload_header(b"\xff\xd8\xff\xe1...", "scan.jpeg"), "image/jpeg")
        self.assertEqual(validate_upload_header(b"II*\x00...", "drawing.tif"), "image/tiff")
        self.assertEqual(validate_upload_header(b"MM\x00*...", "drawing.tiff"), "image/tiff")

    def test_validate_upload_header_rejects_spoofed_and_oversized(self) -> None:
        with self.assertRaises(ValueError):
            validate_upload_header(b"\x89PNG\r\n\x1a\n...", "spoofed.pdf")
        with self.assertRaises(ValueError):
            validate_upload_header(b"not a real pdf", "fake.pdf")
        with self.assertRaises(ValueError):
            validate_upload_header(b"%PDF-1.4" + b"x" * 100, "big.pdf", max_bytes=32)
        with self.assertRaises(ValueError):
            validate_upload_header(b"", "empty.pdf")

    def test_should_escalate_to_vlm_thresholds(self) -> None:
        self.assertTrue(should_escalate_to_vlm(0.79))
        self.assertFalse(should_escalate_to_vlm(0.80))
        self.assertFalse(should_escalate_to_vlm(0.95))
        self.assertTrue(should_escalate_to_vlm(0.95, is_handwritten=True))
        self.assertTrue(should_escalate_to_vlm(0.95, has_complex_table=True))

    def test_dispatch_ocr_action(self) -> None:
        tiles_res = dispatch_ocr_action(
            "plan_pid_tiles",
            {"image_width": 2048, "image_height": 1024, "tile_size": 1024, "overlap_ratio": 0.15},
        )
        self.assertGreaterEqual(tiles_res["count"], 2)

        tags_res = dispatch_ocr_action(
            "deduplicate_tags",
            {
                "detections": [
                    {"tag": "pt-101", "tile_id": "r00_c00", "x": 1, "y": 2, "confidence": 0.8},
                    {"tag": "PT-101", "tile_id": "r00_c01", "x": 1, "y": 2, "confidence": 0.9},
                ]
            },
        )
        self.assertEqual(tags_res["count"], 1)
        self.assertEqual(tags_res["tags"][0]["tile_ids"], ["r00_c00", "r00_c01"])

        self.assertEqual(
            dispatch_ocr_action("route_page", {"has_selectable_text": True, "avg_confidence": 0.95}),
            {"engine": "digital", "escalate_vlm": False, "qa_verified": True},
        )
        self.assertEqual(
            dispatch_ocr_action("route_page", {"has_selectable_text": False, "avg_confidence": 0.85}),
            {"engine": "ocr", "escalate_vlm": False, "qa_verified": True},
        )
        self.assertEqual(
            dispatch_ocr_action("route_page", {"has_selectable_text": False, "avg_confidence": 0.65}),
            {"engine": "vlm", "escalate_vlm": True, "qa_verified": True},
        )

        magic_res = dispatch_ocr_action(
            "validate_magic",
            {
                "header_b64": base64.b64encode(b"%PDF-1.7\n").decode("ascii"),
                "filename": "manual.pdf",
            },
        )
        self.assertEqual(magic_res["mime_type"], "application/pdf")

        with self.assertRaises(ValueError):
            dispatch_ocr_action("unknown_action", {})

    def test_estimate_ocr_quality_clean_empty_and_garbled(self) -> None:
        self.assertEqual(estimate_ocr_quality(""), 0.0)
        self.assertEqual(estimate_ocr_quality("   \n\t  "), 0.0)
        clean_score = estimate_ocr_quality("Valve FCV-204 pressure transmitter PT-101 calibrated OK.")
        self.assertGreaterEqual(clean_score, 0.90)
        garbled_score = estimate_ocr_quality("\ufffd\ufffd\x00\x01\x02###$$$~~~^^^```")
        self.assertLess(garbled_score, 0.50)

    def test_convert_heic_to_png_bytes_passthrough_on_png(self) -> None:
        png_bytes = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR"
        result = convert_heic_to_png_bytes(png_bytes)
        self.assertIs(result, png_bytes)

    def test_extract_document_auto_escalates_to_vlm_on_garbled_ocr(self) -> None:
        png_b64 = base64.b64encode(b"\x89PNG\r\n\x1a\nfake").decode("ascii")
        calls: list[str] = []

        def fake_vision(
            image_b64: str,
            prompt: str,
            model_id: str,
            base_url: str | None = None,
            timeout_s: int = 180,
        ) -> dict[str, object]:
            calls.append(model_id)
            if model_id == "glm-ocr:q8_0":
                return {"response": "\ufffd\ufffd\x00\x01", "eval_count": 5}
            return {"response": "Recovered tag PT-101 and FCV-204.", "eval_count": 12}

        with mock.patch("backend.ocr.service.call_local_ollama_vision", side_effect=fake_vision):
            res = dispatch_ocr_action(
                "extract_document",
                {"image_b64": png_b64, "task": "Text Recognition:"},
            )

        self.assertEqual(calls, ["glm-ocr:q8_0", "qwen3.5:9b"])
        self.assertTrue(res["escalated"])
        self.assertEqual(res["engine"], "vlm-escalated")
        self.assertEqual(res["model"], "qwen3.5:9b")
        self.assertEqual(res["tags"], ["FCV-204", "PT-101"])
        self.assertEqual(res["tag_count"], 2)
        self.assertEqual(res["tokens_out"], 17)

    def test_build_pid_tiles_enforces_max_tiles_guard(self) -> None:
        class _FakeImage:
            size = (4096, 4096)

            def __enter__(self) -> "_FakeImage":
                return self

            def __exit__(self, *args: object) -> None:
                return None

            def crop(self, box: tuple[int, int, int, int]) -> "_FakeImage":
                return self

            def save(self, path: Path, format: str = "PNG") -> None:
                path.write_bytes(b"\x89PNG\r\n\x1a\n")

        fake_pil = types.ModuleType("PIL")
        fake_pil_image = types.ModuleType("PIL.Image")
        fake_pil_image.open = lambda _path: _FakeImage()  # type: ignore[attr-defined]
        fake_pil.Image = fake_pil_image  # type: ignore[attr-defined]

        with tempfile.TemporaryDirectory() as td:
            img_path = Path(td) / "pid.png"
            img_path.write_bytes(b"\x89PNG\r\n\x1a\n")
            service = OcrService(repository=None)  # type: ignore[arg-type]
            with mock.patch.dict(sys.modules, {"PIL": fake_pil, "PIL.Image": fake_pil_image}):
                with self.assertRaises(ValueError):
                    service.build_pid_tiles(
                        str(img_path),
                        tile_size=1024,
                        overlap_ratio=0.15,
                        max_tiles=4,
                    )

    def test_inspect_pdf_raises_clear_error_when_renderer_unavailable(self) -> None:
        pdf_b64 = base64.b64encode(b"%PDF-1.7\n").decode("ascii")
        with (
            mock.patch("backend.ocr.service.importlib.util.find_spec", return_value=None),
            mock.patch("backend.ocr.service.shutil.which", return_value=None),
        ):
            with self.assertRaises(RuntimeError) as ctx:
                dispatch_ocr_action("inspect_pdf", {"pdf_b64": pdf_b64})
        self.assertIn("pypdfium2 or poppler pdftoppm", str(ctx.exception))

    def test_extract_document_rejects_non_loopback_ollama_url(self) -> None:
        png_b64 = base64.b64encode(b"\x89PNG\r\n\x1a\nfake").decode("ascii")
        with mock.patch.dict(os.environ, {"LC_OLLAMA_BASE_URL": "https://example.com"}):
            with self.assertRaises(ValueError) as ctx:
                dispatch_ocr_action("extract_document", {"image_b64": png_b64})
        self.assertIn("non-loopback", str(ctx.exception))

    def test_validate_upload_header_accepts_heic_and_webp(self) -> None:
        heic_bytes = b"\x00\x00\x00\x18ftypheic\x00\x00\x00\x00"
        heif_bytes = b"\x00\x00\x00\x18ftypmif1\x00\x00\x00\x00"
        webp_bytes = b"RIFF\x24\x00\x00\x00WEBPVP8 "
        self.assertEqual(validate_upload_header(heic_bytes, "photo.heic"), "image/heic")
        self.assertEqual(validate_upload_header(heif_bytes, "photo.heif"), "image/heic")
        self.assertEqual(validate_upload_header(webp_bytes, "scan.webp"), "image/webp")
        with self.assertRaises(ValueError):
            validate_upload_header(heic_bytes, "spoof.pdf")
        with self.assertRaises(ValueError):
            validate_upload_header(webp_bytes, "spoof.png")

    def test_extract_document_and_inspect_pdf_validate_magic_bytes(self) -> None:
        bad_b64 = base64.b64encode(b"not an image").decode("ascii")
        with self.assertRaises(ValueError):
            dispatch_ocr_action("extract_document", {"image_b64": bad_b64, "filename": "fake.png"})
        with self.assertRaises(ValueError):
            dispatch_ocr_action("inspect_pdf", {"pdf_b64": bad_b64, "filename": "fake.pdf"})

    def test_keep_best_escalation_blocks_vlm_downgrade(self) -> None:
        png_b64 = base64.b64encode(b"\x89PNG\r\n\x1a\nfake").decode("ascii")
        calls: list[str] = []

        def fake_vision(
            image_b64: str,
            prompt: str,
            model_id: str,
            base_url: str | None = None,
            timeout_s: int = 180,
        ) -> dict[str, object]:
            calls.append(model_id)
            if model_id == "custom-ocr":
                # Clean but slightly below 0.80 threshold (e.g. a couple replacement chars).
                return {"response": "Valve HCVAA-101 PT-101 inspection report \ufffd\ufffd\ufffd", "eval_count": 10}
            # VLM hallucinates badly -> lower quality score.
            return {"response": "\ufffd\ufffd\x00\x01###$$$", "eval_count": 20}

        with mock.patch("backend.ocr.service.call_local_ollama_vision", side_effect=fake_vision):
            res = dispatch_ocr_action(
                "extract_document",
                {
                    "image_b64": png_b64,
                    "profile_ocr_model": "custom-ocr",
                    "profile_vlm_model": "custom-vlm",
                    "threshold": 0.90,
                },
            )

        self.assertEqual(calls, ["custom-ocr", "custom-vlm"])
        self.assertTrue(res["escalated"])
        # Must keep higher-scoring cheap OCR output, NOT downgraded VLM text.
        self.assertEqual(res["model"], "custom-ocr")
        self.assertEqual(res["engine"], "glm-ocr")
        self.assertIn("HCVAA-101", res["text"])
        self.assertFalse(res["qa_verified"])
        self.assertEqual(res["review_status"], "quarantined")
        self.assertIn("latency_ms", res)
        self.assertEqual(res["retries"], 0)

    def test_extract_document_retries_transient_errors(self) -> None:
        png_b64 = base64.b64encode(b"\x89PNG\r\n\x1a\nfake").decode("ascii")
        attempts = {"count": 0}

        def flaky_vision(**kwargs: object) -> dict[str, object]:
            attempts["count"] += 1
            if attempts["count"] <= 2:
                raise urllib.error.URLError("temporary loopback reset")
            return {"response": "Valve PT-101 OK after retry.", "eval_count": 8}

        with (
            mock.patch("backend.ocr.service.call_local_ollama_vision", side_effect=flaky_vision),
            mock.patch("backend.ocr.service.time.sleep") as mock_sleep,
        ):
            res = dispatch_ocr_action(
                "extract_document",
                {"image_b64": png_b64, "max_retries": 2},
            )

        self.assertEqual(attempts["count"], 3)
        self.assertEqual(mock_sleep.call_count, 2)
        self.assertEqual(res["retries"], 2)
        self.assertTrue(res["qa_verified"])
        self.assertEqual(res["review_status"], "auto_pass")

    def test_inspect_pdf_native_text_skips_ollama_and_tracks_truncation(self) -> None:
        pdf_b64 = base64.b64encode(b"%PDF-1.7\n").decode("ascii")
        native_pages = [
            "Page one digital text for pump PT-101 operating pressure normal.",
            "Page two digital text for valve HCVAA-102 calibration record.",
            "Page three digital text for tank TK-301 level transmitter check.",
            "Page four digital text for compressor CP-401 seal gas pressure.",
        ]
        with (
            mock.patch("backend.ocr.service._extract_native_pdf_text", return_value=native_pages),
            mock.patch("backend.ocr.service.call_local_ollama_vision") as mock_ollama,
        ):
            all_res = dispatch_ocr_action("inspect_pdf", {"pdf_b64": pdf_b64})
            capped_res = dispatch_ocr_action("inspect_pdf", {"pdf_b64": pdf_b64, "max_pages": 2})

        mock_ollama.assert_not_called()
        self.assertEqual(all_res["page_count"], 4)
        self.assertEqual(all_res["total_pages"], 4)
        self.assertFalse(all_res["truncated"])
        self.assertTrue(all_res["qa_verified"])
        self.assertEqual(all_res["pages"][0]["route_tier"], "digital")
        self.assertIn("HCVAA-102", all_res["tags"])

        self.assertEqual(capped_res["page_count"], 2)
        self.assertEqual(capped_res["total_pages"], 4)
        self.assertTrue(capped_res["truncated"])
        self.assertTrue(capped_res["qa_verified"])

    def test_dispatch_build_pid_tiles_action(self) -> None:
        class _FakeImage:
            size = (2048, 1024)

            def __enter__(self) -> "_FakeImage":
                return self

            def __exit__(self, *args: object) -> None:
                return None

            def crop(self, box: tuple[int, int, int, int]) -> "_FakeImage":
                return self

            def save(self, path: Path, format: str = "PNG") -> None:
                path.write_bytes(b"\x89PNG\r\n\x1a\n")

        fake_pil = types.ModuleType("PIL")
        fake_pil_image = types.ModuleType("PIL.Image")
        fake_pil_image.open = lambda _path: _FakeImage()  # type: ignore[attr-defined]
        fake_pil.Image = fake_pil_image  # type: ignore[attr-defined]

        with tempfile.TemporaryDirectory() as td:
            img_path = Path(td) / "pid.png"
            img_path.write_bytes(b"\x89PNG\r\n\x1a\n")
            with mock.patch.dict(sys.modules, {"PIL": fake_pil, "PIL.Image": fake_pil_image}):
                res = dispatch_ocr_action(
                    "build_pid_tiles",
                    {"image_path": str(img_path), "tile_size": 1024, "overlap_ratio": 0.15},
                )
        self.assertTrue(res["qa_verified"])
        self.assertGreaterEqual(res["count"], 2)
        self.assertEqual(len(res["tiles"]), res["count"])


class RagServiceTests(unittest.TestCase):
    def test_chunk_document_preserves_heading_and_table_with_tags(self) -> None:
        md = (
            "# Pump Inspection Table\n"
            "| Tag | Status | SOP |\n"
            "| --- | ------ | --- |\n"
            "| PT-101 | OK | SOP-014 |\n"
            "| FCV-204A | CHECK | SOP-022 |\n\n"
            "General note about cooling water header."
        )
        chunks = chunk_document(md, document_id="doc1", page_no=3, max_chars=200)
        self.assertGreaterEqual(len(chunks), 1)
        first = chunks[0]
        self.assertIn("# Pump Inspection Table", first["content"])
        self.assertIn("| PT-101 | OK | SOP-014 |", first["content"])
        self.assertIn("| FCV-204A | CHECK | SOP-022 |", first["content"])
        self.assertIn("PT-101", first["tags"])
        self.assertIn("FCV-204A", first["tags"])
        self.assertIn("SOP-014", first["tags"])
        self.assertIn("SOP-022", first["tags"])
        self.assertEqual(first["page_no"], 3)

    def test_bm25_scores_boosts_exact_tag_match(self) -> None:
        chunks = [
            {"chunk_id": "c1", "content": "Calibrate pressure transmitter procedure."},
            {"chunk_id": "c2", "content": "Calibrate PT-101 pressure transmitter per SOP-014."},
            {"chunk_id": "c3", "content": "Boiler feed water pump alignment."},
        ]
        scores = bm25_scores("Calibrate PT-101", chunks)
        self.assertGreater(scores["c2"], scores["c1"])
        self.assertGreater(scores["c1"], scores["c3"])

    def test_cosine_similarity_handles_zero_vectors(self) -> None:
        self.assertAlmostEqual(cosine_similarity([1.0, 0.0], [1.0, 0.0]), 1.0)
        self.assertAlmostEqual(cosine_similarity([1.0, 0.0], [0.0, 1.0]), 0.0)
        self.assertEqual(cosine_similarity([0.0, 0.0], [1.0, 2.0]), 0.0)
        self.assertEqual(cosine_similarity([], []), 0.0)
        with self.assertRaises(ValueError):
            cosine_similarity([1.0], [1.0, 2.0])

    def test_reciprocal_rank_fusion_exact_formula(self) -> None:
        fused = reciprocal_rank_fusion(["a", "b", "c"], ["b", "d", "a"], k=60)
        scores = dict(fused)
        self.assertAlmostEqual(scores["a"], 1.0 / 61 + 1.0 / 63)
        self.assertAlmostEqual(scores["b"], 1.0 / 62 + 1.0 / 61)
        self.assertAlmostEqual(scores["c"], 1.0 / 63)
        self.assertAlmostEqual(scores["d"], 1.0 / 62)
        self.assertEqual(fused[0][0], "b")

    def test_dispatch_rag_action(self) -> None:
        chunk_res = dispatch_rag_action(
            "chunk",
            {
                "text": "# Header\nCheck PT-101 under SOP-014.",
                "document_id": "docX",
                "page_no": 2,
            },
        )
        self.assertEqual(chunk_res["count"], 1)
        self.assertIn("PT-101", chunk_res["chunks"][0]["tags"])

        search_res = dispatch_rag_action(
            "hybrid_search",
            {
                "query": "PT-101 inspection",
                "chunks": [
                    {"chunk_id": "c1", "document_id": "d1", "content": "Cooling tower fan", "embedding": [0.0, 1.0]},
                    {"chunk_id": "c2", "document_id": "d1", "content": "PT-101 inspection guide", "embedding": [1.0, 0.0]},
                ],
                "query_embedding": [1.0, 0.0],
                "top_k": 2,
                "rrf_k": 60,
            },
        )
        # Orthogonal zero-cosine noise chunk c1 is excluded by default min_cosine=0.15 floor.
        self.assertEqual(search_res["count"], 1)
        self.assertEqual(search_res["hits"][0]["chunk_id"], "c2")

        with self.assertRaises(ValueError):
            dispatch_rag_action("unknown_action", {})


if __name__ == "__main__":
    unittest.main()
