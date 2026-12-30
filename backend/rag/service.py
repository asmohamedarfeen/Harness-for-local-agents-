"""Business logic for semantic chunking, local embedding, and hybrid RRF search."""

from __future__ import annotations

import hashlib
import logging
import math
import os
import re
from collections import Counter
from typing import Any

from backend.rag.repository import RagRepository
from backend.rag.schemas import KbIngestRequest, KbSearchHit, KbSearchQuery
from backend.rag.store import STOPWORDS

from backend.shared.ocr_constants import EQUIPMENT_TAG_PATTERN, MAX_INDEXED_TEXT_CHARS
_TOKEN_PATTERN = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")
_HEADING_RE = re.compile(r"^(#{1,6})\s+(.+?)\s*$")
_TABLE_SEP_RE = re.compile(r"^\s*\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?\s*$")


def _extract_query_tags(query: str) -> set[str]:
    """Extract normalized uppercase equipment tags from a query (case-insensitive)."""
    if not query:
        return set()
    return {m.upper() for m in EQUIPMENT_TAG_PATTERN.findall(query.upper())}


def _tag_matches_content(tag: str, content: str, chunk_tags_upper: set[str]) -> bool:
    """Exact case-insensitive word-boundary tag match (PSV-10 must NOT match PSV-101)."""
    upper_tag = tag.upper()
    if upper_tag in chunk_tags_upper:
        return True
    pattern = rf"(?<![A-Za-z0-9]){re.escape(upper_tag)}(?![A-Za-z0-9])"
    return bool(re.search(pattern, content, flags=re.IGNORECASE))


def extract_equipment_tags(text: str) -> list[str]:
    """Extract sorted unique equipment tags and SOP IDs matching ``XX-123`` style."""
    return sorted(set(EQUIPMENT_TAG_PATTERN.findall(text)))


def _is_table_line(line: str) -> bool:
    stripped = line.strip()
    return stripped.startswith("|") and stripped.count("|") >= 2


def _is_heading_line(line: str) -> bool:
    return bool(_HEADING_RE.match(line.strip()))


def _parse_heading(line: str) -> tuple[int, str] | None:
    m = _HEADING_RE.match(line.strip())
    if not m:
        return None
    return len(m.group(1)), m.group(2).strip()


def _format_context_header(
    filename: str,
    section_path: str,
    page_no: int,
    max_chars: int,
) -> str:
    """Build a concise contextual header when ``section_path`` or ``filename`` is present."""
    if not filename and not section_path:
        return ""
    parts: list[str] = []
    if filename:
        parts.append(filename.strip())
    if section_path:
        parts.append(section_path.strip())
    parts.append(f"p.{page_no}")
    label = " | ".join(p for p in parts if p)
    budget = max(24, max_chars // 3)
    if len(label) + 2 > budget:
        label = label[: max(10, budget - 5)].rstrip() + "..."
    return f"[{label}]"


def _split_markdown_table(
    table_text: str,
    max_chars: int,
    *,
    prefix: str = "",
) -> list[str]:
    """Split a Markdown table strictly on row boundaries, repeating header + separator rows."""
    lines = [ln.rstrip() for ln in table_text.splitlines() if ln.strip()]
    if not lines:
        return []

    full = f"{prefix}{table_text}" if prefix else table_text
    if len(full) <= max_chars:
        return [full]

    if len(lines) >= 2 and _TABLE_SEP_RE.match(lines[1]):
        header_lines = lines[:2]
        data_rows = lines[2:]
    else:
        header_lines = lines[:1]
        data_rows = lines[1:]

    if not data_rows:
        return [full]

    header_block = f"{prefix}" + "\n".join(header_lines)
    chunks: list[str] = []
    current_rows: list[str] = []

    for row in data_rows:
        candidate = "\n".join([header_block, *current_rows, row])
        if current_rows and len(candidate) > max_chars:
            chunks.append("\n".join([header_block, *current_rows]))
            current_rows = [row]
        else:
            current_rows.append(row)

    if current_rows:
        chunks.append("\n".join([header_block, *current_rows]))
    return chunks


def _split_into_blocks(text: str) -> list[tuple[str, str]]:
    """Split markdown text into ``(kind, content)`` blocks.

    Kinds are ``"heading"``, ``"table"``, and ``"paragraph"``.
    """
    lines = text.splitlines()
    blocks: list[tuple[str, str]] = []
    i = 0
    n = len(lines)

    while i < n:
        stripped = lines[i].strip()
        if not stripped:
            i += 1
            continue

        if _is_heading_line(lines[i]):
            blocks.append(("heading", lines[i].rstrip()))
            i += 1
            continue

        if _is_table_line(lines[i]):
            table_lines: list[str] = []
            while i < n and _is_table_line(lines[i]):
                table_lines.append(lines[i].rstrip())
                i += 1
            blocks.append(("table", "\n".join(table_lines)))
            continue

        para_lines: list[str] = []
        while (
            i < n
            and lines[i].strip()
            and not _is_heading_line(lines[i])
            and not _is_table_line(lines[i])
        ):
            para_lines.append(lines[i].rstrip())
            i += 1
        blocks.append(("paragraph", "\n".join(para_lines)))

    return blocks


def _split_oversize_block(
    block: str,
    max_chars: int,
    *,
    overlap_chars: int = 0,
) -> list[str]:
    """Split a single prose block exceeding ``max_chars`` on natural boundaries with overlap."""
    if len(block) <= max_chars:
        return [block]

    parts: list[str] = []
    remaining = block.strip()
    safe_overlap = max(0, min(int(overlap_chars), max_chars // 3))

    while len(remaining) > max_chars:
        window = remaining[:max_chars]
        split_at = -1
        natural_split = False

        # Prefer newline boundary in the second half of the window.
        nl_idx = window.rfind("\n")
        if nl_idx >= max_chars // 3:
            split_at = nl_idx
            natural_split = True

        # Next prefer sentence boundary ('. ', '? ', '! ').
        if split_at == -1:
            for sep in (". ", "? ", "! "):
                idx = window.rfind(sep)
                if idx >= max_chars // 3:
                    split_at = max(split_at, idx + 1)
                    natural_split = True

        # Next prefer whitespace boundary.
        if split_at == -1:
            sp_idx = window.rfind(" ")
            if sp_idx > 0:
                split_at = sp_idx
                natural_split = True

        # Last resort: hard cut at max_chars (no overlap on unbroken tokens).
        if split_at <= 0:
            split_at = max_chars
            natural_split = False

        piece = remaining[:split_at].rstrip()
        if piece:
            parts.append(piece)

        next_remaining = remaining[split_at:].lstrip()
        if natural_split and safe_overlap > 0 and next_remaining:
            tail_start = max(0, len(piece) - safe_overlap)
            # Snap forward to a whitespace boundary so overlap starts on a whole word.
            ws = piece.find(" ", tail_start)
            if ws != -1 and ws + 1 < len(piece):
                overlap_text = piece[ws + 1 :].strip()
            else:
                overlap_text = piece[tail_start:].strip()
            if overlap_text and len(overlap_text) + 1 + len(next_remaining) > len(next_remaining):
                # Ensure forward progress: only prepend overlap if it stays well below max_chars.
                if len(overlap_text) < max(1, split_at // 2):
                    next_remaining = f"{overlap_text} {next_remaining}"
        remaining = next_remaining

    if remaining:
        parts.append(remaining)
    return parts


def _normalize_dedup_key(text: str) -> str:
    """Compute a whitespace-normalized content fingerprint for chunk deduplication."""
    collapsed = re.sub(r"\s+", " ", (text or "").strip().lower())[:400]
    return hashlib.sha256(collapsed.encode("utf-8")).hexdigest()[:16]


def _folder_from_source_path(source_path: str) -> str:
    """Extract a concise relative-style folder label from a document ``source_path``."""
    raw = (source_path or "").strip()
    if not raw:
        return ""
    parent = os.path.normpath(os.path.dirname(raw))
    if parent in {"", ".", os.sep}:
        return ""
    parts = [p for p in parent.replace("\\", "/").split("/") if p]
    if os.path.isabs(raw) and len(parts) > 3:
        return "/".join(parts[-3:])
    return "/".join(parts)


def _build_single_page_chunks(
    text: str,
    document_id: str,
    page_no: int,
    max_chars: int,
    *,
    filename: str = "",
    initial_section_path: str = "",
    overlap_chars: int = 80,
    provenance: dict[str, Any] | None = None,
    chunk_offset: int = 0,
) -> list[dict[str, Any]]:
    blocks = _split_into_blocks(text)
    if not blocks:
        return []

    heading_stack: list[tuple[int, str]] = []
    if initial_section_path.strip():
        heading_stack.append((1, initial_section_path.strip()))

    def _current_section_path() -> str:
        return " > ".join(title for _, title in heading_stack)

    # Emit tuples of (section_path, text_piece) keeping headings & tables intact.
    pieces: list[tuple[str, str]] = []
    i = 0
    while i < len(blocks):
        kind, content = blocks[i]
        if kind == "heading":
            # Collect consecutive headings cleanly without swallowing any heading as body.
            heading_lines: list[str] = []
            while i < len(blocks) and blocks[i][0] == "heading":
                h_line = blocks[i][1]
                heading_lines.append(h_line)
                parsed = _parse_heading(h_line)
                if parsed is not None:
                    lvl, title = parsed
                    while heading_stack and heading_stack[-1][0] >= lvl:
                        heading_stack.pop()
                    heading_stack.append((lvl, title))
                i += 1
            sec_path = _current_section_path()
            ctx_hdr = _format_context_header(filename, sec_path, page_no, max_chars)
            heading_joined = "\n".join(heading_lines)
            if i < len(blocks):
                next_kind, next_content = blocks[i]
                i += 1
                header_prefix = f"{ctx_hdr}\n{heading_joined}\n" if ctx_hdr else f"{heading_joined}\n"
                if next_kind == "table":
                    table_parts = _split_markdown_table(
                        next_content, max_chars, prefix=header_prefix
                    )
                    for tp in table_parts:
                        pieces.append((sec_path, tp))
                else:
                    combined = f"{ctx_hdr}\n{heading_joined}\n\n{next_content}" if ctx_hdr else f"{heading_joined}\n\n{next_content}"
                    if len(combined) <= max_chars:
                        pieces.append((sec_path, combined))
                    else:
                        budget = max(80, max_chars - len(header_prefix) - 1)
                        sub_parts = _split_oversize_block(
                            next_content, budget, overlap_chars=overlap_chars
                        )
                        for sp in sub_parts:
                            pieces.append((sec_path, f"{header_prefix}\n{sp}" if not header_prefix.endswith("\n") else f"{header_prefix}{sp}"))
            else:
                standalone = f"{ctx_hdr}\n{heading_joined}" if ctx_hdr else heading_joined
                pieces.append((sec_path, standalone))
            continue

        sec_path = _current_section_path()
        ctx_hdr = _format_context_header(filename, sec_path, page_no, max_chars)
        hdr_prefix = f"{ctx_hdr}\n" if ctx_hdr else ""
        if kind == "table":
            for tp in _split_markdown_table(content, max_chars, prefix=hdr_prefix):
                pieces.append((sec_path, tp))
        else:
            body_budget = max(80, max_chars - len(hdr_prefix)) if hdr_prefix else max_chars
            for sp in _split_oversize_block(content, body_budget, overlap_chars=overlap_chars):
                pieces.append((sec_path, f"{hdr_prefix}{sp}" if hdr_prefix else sp))
        i += 1

    merged: list[tuple[str, str]] = []
    cur_sec = ""
    cur_text = ""
    for sec_path, piece in pieces:
        if not cur_text:
            cur_sec = sec_path
            cur_text = piece
            continue
        candidate = f"{cur_text}\n\n{piece}"
        if sec_path == cur_sec and len(candidate) <= max_chars:
            cur_text = candidate
        else:
            merged.append((cur_sec, cur_text))
            cur_sec = sec_path
            cur_text = piece
    if cur_text:
        merged.append((cur_sec, cur_text))

    prov = provenance if isinstance(provenance, dict) else {}
    chunks: list[dict[str, Any]] = []
    for idx, (sec_path, content) in enumerate(merged):
        chunk_idx = chunk_offset + idx
        chunk_dict: dict[str, Any] = {
            "chunk_id": f"{document_id}_p{page_no}_c{chunk_idx:03d}",
            "document_id": document_id,
            "page_no": page_no,
            "content": content,
            "tags": extract_equipment_tags(content),
            "section_path": sec_path,
        }
        for key in ("ocr_engine", "ocr_quality", "route_tier", "review_status", "tile_id", "bbox_json"):
            if key in prov and prov[key] is not None:
                chunk_dict[key] = prov[key]
        chunks.append(chunk_dict)
    return chunks


def chunk_document(
    text: str,
    document_id: str,
    page_no: int = 1,
    max_chars: int = 900,
    *,
    filename: str = "",
    section_path: str = "",
    overlap_chars: int = 80,
    provenance: dict[str, Any] | None = None,
    tile_segments: list[dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    """Table-aware contextual chunker preserving headings, table headers, and tag provenance."""
    if max_chars <= 0:
        raise ValueError(f"max_chars must be positive, got {max_chars}")

    if isinstance(tile_segments, list) and tile_segments:
        out: list[dict[str, Any]] = []
        for seg in tile_segments:
            if not isinstance(seg, dict):
                continue
            seg_text = str(seg.get("text", "") or "")
            if not seg_text.strip():
                continue
            seg_prov = dict(provenance) if isinstance(provenance, dict) else {}
            for key in ("ocr_engine", "ocr_quality", "route_tier", "review_status", "tile_id", "bbox_json"):
                if key in seg and seg[key] is not None:
                    seg_prov[key] = seg[key]
            out.extend(
                _build_single_page_chunks(
                    seg_text,
                    document_id,
                    page_no,
                    max_chars,
                    filename=filename,
                    initial_section_path=str(seg.get("section_path") or section_path),
                    overlap_chars=overlap_chars,
                    provenance=seg_prov,
                    chunk_offset=len(out),
                )
            )
        return out

    if not text or not text.strip():
        return []

    return _build_single_page_chunks(
        text,
        document_id,
        page_no,
        max_chars,
        filename=filename,
        initial_section_path=section_path,
        overlap_chars=overlap_chars,
        provenance=provenance,
    )


def _tokenize(text: str) -> list[str]:
    return _TOKEN_PATTERN.findall(text.lower())


def bm25_scores(
    query: str,
    chunks: list[dict[str, Any]],
    k1: float = 1.5,
    b: float = 0.75,
    tag_boost: float = 2.0,
) -> dict[str, float]:
    """Compute pure-Python BM25 lexical scores with exact tag/SOP ID boosting."""
    if not chunks:
        return {}

    query_tokens = [
        tok
        for tok in _tokenize(query)
        if (len(tok) > 1 or tok.isdigit()) and tok not in STOPWORDS
    ]
    query_tags = _extract_query_tags(query)
    if not query_tokens and not query_tags:
        return {str(c["chunk_id"]): 0.0 for c in chunks}

    docs: list[tuple[str, Counter[str], int, set[str], str]] = []
    doc_freq: Counter[str] = Counter()
    total_len = 0

    for chunk in chunks:
        cid = str(chunk["chunk_id"])
        content = str(chunk.get("content", ""))
        tokens = _tokenize(content)
        tf = Counter(tokens)
        dl = len(tokens)
        total_len += dl
        for term in tf:
            doc_freq[term] += 1
        chunk_tags = {str(t).upper() for t in (chunk.get("tags") or extract_equipment_tags(content))}
        docs.append((cid, tf, dl, chunk_tags, content))

    num_docs = len(docs)
    avgdl = (total_len / num_docs) if num_docs > 0 else 1.0
    if avgdl == 0.0:
        avgdl = 1.0

    scores: dict[str, float] = {}
    for cid, tf, dl, chunk_tags, content in docs:
        score = 0.0
        for term in query_tokens:
            freq = tf.get(term, 0)
            if freq == 0:
                continue
            df = doc_freq.get(term, 0)
            idf = math.log(1.0 + (num_docs - df + 0.5) / (df + 0.5))
            denom = freq + k1 * (1.0 - b + b * (dl / avgdl))
            score += idf * ((freq * (k1 + 1.0)) / denom)

        if query_tags:
            for tag in query_tags:
                if _tag_matches_content(tag, content, chunk_tags):
                    score += tag_boost

        scores[cid] = score

    return scores


def cosine_similarity(a: list[float], b: list[float]) -> float:
    """Compute cosine similarity between two vectors, guarding zero/non-finite safely."""
    if len(a) != len(b):
        raise ValueError(f"Vector length mismatch: {len(a)} != {len(b)}")
    if not a:
        return 0.0

    dot = 0.0
    norm_a_sq = 0.0
    norm_b_sq = 0.0
    for x_raw, y_raw in zip(a, b):
        x = float(x_raw)
        y = float(y_raw)
        if not (math.isfinite(x) and math.isfinite(y)):
            return 0.0
        dot += x * y
        norm_a_sq += x * x
        norm_b_sq += y * y
    if norm_a_sq <= 0.0 or norm_b_sq <= 0.0:
        return 0.0
    if not (math.isfinite(dot) and math.isfinite(norm_a_sq) and math.isfinite(norm_b_sq)):
        return 0.0
    sim = dot / (math.sqrt(norm_a_sq) * math.sqrt(norm_b_sq))
    return sim if math.isfinite(sim) else 0.0


def reciprocal_rank_fusion(
    lexical_ids: list[str],
    vector_ids: list[str],
    k: int = 60,
) -> list[tuple[str, float]]:
    """Fuse lexical and vector rankings using exact RRF ``1 / (k + rank)``."""
    if k <= 0:
        raise ValueError(f"k must be positive, got {k}")

    fused: dict[str, float] = {}
    for ranking in (lexical_ids, vector_ids):
        seen: set[str] = set()
        rank = 1
        for item_id in ranking:
            if item_id in seen:
                continue
            seen.add(item_id)
            fused[item_id] = fused.get(item_id, 0.0) + (1.0 / (k + rank))
            rank += 1

    return sorted(fused.items(), key=lambda pair: (-pair[1], pair[0]))


def _apply_tag_boost(
    scores: dict[str, float],
    query: str,
    by_id: dict[str, dict[str, Any]],
    tag_boost: float = 2.0,
) -> dict[str, float]:
    """Boost lexical scores by ``tag_boost`` for exact case-insensitive word-boundary tag matches."""
    query_tags = _extract_query_tags(query)
    if not query_tags:
        return scores
    boosted = dict(scores)
    for cid, chunk in by_id.items():
        content = str(chunk.get("content", ""))
        chunk_tags = {str(t).upper() for t in (chunk.get("tags") or extract_equipment_tags(content))}
        bonus = sum(
            tag_boost for tag in query_tags if _tag_matches_content(tag, content, chunk_tags)
        )
        if bonus > 0.0:
            boosted[cid] = boosted.get(cid, 0.0) + bonus
    return boosted


def _build_hit(
    cid: str,
    score: float,
    chunk: dict[str, Any],
    lex_scores: dict[str, float],
    vec_scores: dict[str, float],
) -> dict[str, Any]:
    source_path = str(chunk.get("source_path") or "")
    hit: dict[str, Any] = {
        "chunk_id": cid,
        "document_id": chunk.get("document_id"),
        "filename": chunk.get("filename", chunk.get("document_id")),
        "page_no": chunk.get("page_no", 1),
        "content": chunk.get("content", ""),
        "tags": chunk.get("tags", []),
        "score": score,
        "bm25_score": lex_scores.get(cid, 0.0),
        "vector_score": vec_scores.get(cid, 0.0),
        "department": chunk.get("department", "general"),
        "classification": chunk.get("classification", "internal"),
        "sha256": chunk.get("sha256", ""),
        "source_path": source_path,
        "doc_type": str(chunk.get("doc_type") or "sop"),
        "folder": _folder_from_source_path(source_path),
    }
    for prov_key in (
        "ocr_engine",
        "ocr_quality",
        "route_tier",
        "section_path",
        "tile_id",
        "bbox_json",
        "blob_sha256",
        "ocr_doc_id",
        "embedding_model",
    ):
        val = chunk.get(prov_key)
        if val is not None:
            hit[prov_key] = val
    return hit


_CITATION_BRACKET_RE = re.compile(r"\[([^\[\]]+)\](?!\()")
_CITATION_PAGE_RE = re.compile(
    r"^(?P<ref>.+?)\s*(?:[\u00b7|,;])\s*(?:p\.?|page)\s*(?P<page>\d+)\s*$",
    re.IGNORECASE,
)
_VERIFY_TAG_RE = re.compile(r"\b[A-Z]{2,5}-\d{2,4}[A-Z]?\b")
_VERIFY_UNIT_CLAIM_RE = re.compile(
    r"\b\d+(?:\.\d+)?\s*(?:"
    r"barg|bara|bar|psig|psi|kpa|mpa|"
    r"°\s*c|°\s*f|deg\s*c|deg\s*f|"
    r"mm/s|m/s|nm3/h|m3/h|kg/h|t/h|lpm|gpm|tpd|"
    r"kg|mg|tons|tonnes|ton|tonne|"
    r"mw|kw|kv|hz|rpm|mm|cm|km|ml|nm3|m3|"
    r"ppm|ppb|pct|%|hrs|hr|hours|hour|mins|min|sec|days|"
    r"inr|usd|crore|lakh"
    r")\b",
    re.IGNORECASE,
)


def rerank_hits(
    query: str,
    hits: list[dict[str, Any]],
    *,
    top_k: int | None = None,
) -> list[dict[str, Any]]:
    """Deterministic pure-stdlib cross-feature reranker for top-N RRF hits.

    Combines:
    - Normalized RRF score (0.45)
    - Exact non-stopword query term coverage ratio (0.25)
    - Equipment-tag exact boundary match bonus (0.20)
    - Exact phrase / bigram proximity bonus (0.10)
    - OCR quality confidence weight (0.65 + 0.35 * ocr_quality when present, else 1.0)
    Preserves deterministic original order on exact ties.
    """
    if len(hits) <= 1:
        out = [dict(h) for h in hits]
        if top_k is not None:
            return out[: max(0, int(top_k))]
        return out

    q_lower = (query or "").strip().lower()
    q_tokens_all = _tokenize(q_lower)
    q_terms = [t for t in q_tokens_all if (len(t) > 1 or t.isdigit()) and t not in STOPWORDS]
    q_term_set = set(q_terms)
    q_tags = _extract_query_tags(query or "")
    q_bigrams = (
        {(q_terms[i], q_terms[i + 1]) for i in range(len(q_terms) - 1)}
        if len(q_terms) >= 2
        else set()
    )
    q_phrase = " ".join(q_terms) if len(q_terms) >= 2 else ""

    max_rrf = max((float(h.get("score", 0.0) or 0.0) for h in hits), default=0.0)
    scored: list[tuple[float, float, int, dict[str, Any]]] = []

    for idx, hit in enumerate(hits):
        orig_score = float(hit.get("score", 0.0) or 0.0)
        norm_rrf = (orig_score / max_rrf) if max_rrf > 0.0 else 0.0
        content = str(hit.get("content", ""))
        content_lower = content.lower()
        c_tokens = _tokenize(content_lower)
        c_token_set = set(c_tokens)

        term_cov = (len(q_term_set & c_token_set) / len(q_term_set)) if q_term_set else 0.0

        if q_tags:
            chunk_tags_upper = {
                str(t).upper() for t in (hit.get("tags") or extract_equipment_tags(content))
            }
            matched_tags = sum(
                1 for tag in q_tags if _tag_matches_content(tag, content, chunk_tags_upper)
            )
            tag_bonus = matched_tags / len(q_tags)
        else:
            tag_bonus = 0.0

        phrase_prox = 0.0
        if q_phrase:
            collapsed_content = " ".join(c_tokens)
            if q_phrase in collapsed_content:
                phrase_prox = 1.0
            elif q_bigrams:
                c_bigrams = {(c_tokens[i], c_tokens[i + 1]) for i in range(len(c_tokens) - 1)}
                phrase_prox = len(q_bigrams & c_bigrams) / len(q_bigrams)

        base = 0.45 * norm_rrf + 0.25 * term_cov + 0.20 * tag_bonus + 0.10 * phrase_prox

        q_raw = hit.get("ocr_quality")
        if isinstance(q_raw, (int, float)) and not isinstance(q_raw, bool) and math.isfinite(float(q_raw)):
            q_val = max(0.0, min(1.0, float(q_raw)))
            quality_weight = 0.65 + 0.35 * q_val
        else:
            quality_weight = 1.0

        rerank_score = round(base * quality_weight, 6)
        enriched = dict(hit)
        enriched["rrf_score"] = orig_score
        enriched["rerank_score"] = rerank_score
        scored.append((rerank_score, orig_score, idx, enriched))

    scored.sort(key=lambda item: (-item[0], -item[1], item[2]))
    reranked = [item[3] for item in scored]
    if top_k is not None:
        return reranked[: max(0, int(top_k))]
    return reranked


def _match_citation_hits(
    citation_text: str,
    hits: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Map an inline citation string like ``doc.pdf · p.4`` or ``doc_id`` to matching hits."""
    clean = citation_text.strip()
    if not clean:
        return []
    m = _CITATION_PAGE_RE.match(clean)
    if m:
        ref = m.group("ref").strip().lower()
        page_no = int(m.group("page"))
        matched: list[dict[str, Any]] = []
        for h in hits:
            fname = str(h.get("filename") or "").strip().lower()
            doc_id = str(h.get("document_id") or "").strip().lower()
            h_page = int(h.get("page_no", 1) or 1)
            if h_page == page_no and (ref == fname or ref == doc_id or os.path.basename(fname) == ref):
                matched.append(h)
        return matched

    ref_lower = clean.lower()
    return [
        h
        for h in hits
        if ref_lower
        in {
            str(h.get("document_id") or "").strip().lower(),
            str(h.get("chunk_id") or "").strip().lower(),
            str(h.get("filename") or "").strip().lower(),
            os.path.basename(str(h.get("filename") or "").strip().lower()),
        }
    ]


def _normalize_claim_ws(text: str) -> str:
    return re.sub(r"\s+", " ", (text or "").strip().lower())


def _claim_present_in_text(claim: str, hay_texts: list[str], *, is_tag: bool) -> bool:
    if is_tag:
        pat = re.compile(rf"(?<![A-Za-z0-9]){re.escape(claim)}(?![A-Za-z0-9])", re.IGNORECASE)
        return any(pat.search(t) for t in hay_texts)
    norm_claim_nospace = re.sub(r"\s+", "", claim.lower())
    for t in hay_texts:
        if norm_claim_nospace in re.sub(r"\s+", "", t.lower()):
            return True
    return False


def verify_citations(
    answer_text: str,
    hits: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Verify inline ``[filename · p.N]`` / ``[doc_id]`` citations and factual claims against hits."""
    text = str(answer_text or "")
    hit_list = list(hits) if isinstance(hits, list) else []
    all_hit_texts = [str(h.get("content") or "") for h in hit_list]

    invalid_citations: list[str] = []
    unsupported_claims: list[str] = []
    seen_invalid: set[str] = set()
    seen_unsupported: set[str] = set()
    total_citations = 0
    valid_citations = 0

    segments = [s.strip() for s in re.split(r"(?<=[.!?])\s+|\n+", text) if s.strip()]
    for seg in segments:
        seg_matched_hits: list[dict[str, Any]] = []
        seg_had_citation = False
        for cm in _CITATION_BRACKET_RE.finditer(seg):
            raw_cite = cm.group(1).strip()
            if not raw_cite:
                continue
            # Skip markdown/checkbox tokens like [x] or [ ]
            if len(raw_cite) <= 1:
                continue
            seg_had_citation = True
            total_citations += 1
            matched = _match_citation_hits(raw_cite, hit_list)
            if matched:
                valid_citations += 1
                seg_matched_hits.extend(matched)
            else:
                if raw_cite not in seen_invalid:
                    seen_invalid.add(raw_cite)
                    invalid_citations.append(raw_cite)

        ref_texts = (
            [str(h.get("content") or "") for h in seg_matched_hits]
            if seg_had_citation
            else all_hit_texts
        )

        # Strip bracketed citations before extracting factual claims.
        claim_surface = _CITATION_BRACKET_RE.sub(" ", seg)
        for tag in _VERIFY_TAG_RE.findall(claim_surface):
            if not _claim_present_in_text(tag, ref_texts, is_tag=True):
                if tag not in seen_unsupported:
                    seen_unsupported.add(tag)
                    unsupported_claims.append(tag)

        for num_claim in _VERIFY_UNIT_CLAIM_RE.findall(claim_surface):
            cleaned_claim = _normalize_claim_ws(num_claim)
            if not _claim_present_in_text(cleaned_claim, ref_texts, is_tag=False):
                if cleaned_claim not in seen_unsupported:
                    seen_unsupported.add(cleaned_claim)
                    unsupported_claims.append(cleaned_claim)

    if total_citations > 0:
        validity_rate = round(valid_citations / total_citations, 4)
    else:
        validity_rate = 0.0 if unsupported_claims else 1.0

    verified = len(invalid_citations) == 0 and len(unsupported_claims) == 0
    return {
        "verified": verified,
        "citation_validity_rate": validity_rate,
        "invalid_citations": invalid_citations,
        "unsupported_claims": unsupported_claims,
    }


def _chunk_multipage_text(
    text: str,
    document_id: str,
    *,
    default_page_no: int = 1,
    max_chars: int = 900,
    filename: str = "",
    overlap_chars: int = 80,
    provenance: dict[str, Any] | None = None,
    tile_segments: list[dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    """Split text on ``\\f`` form-feed page breaks preserving ``page_no > 1`` and ``tile_segments``."""
    if "\f" not in text:
        return chunk_document(
            text=text,
            document_id=document_id,
            page_no=default_page_no,
            max_chars=max_chars,
            filename=filename,
            overlap_chars=overlap_chars,
            provenance=provenance,
            tile_segments=tile_segments,
        )

    valid_segments = (
        [seg for seg in tile_segments if isinstance(seg, dict)]
        if isinstance(tile_segments, list)
        else []
    )
    has_page_nos = any(seg.get("page_no") is not None for seg in valid_segments)
    segments_by_page: dict[int, list[dict[str, Any]]] = {}
    unnumbered_segments: list[dict[str, Any]] = []
    if valid_segments:
        if has_page_nos:
            for seg in valid_segments:
                raw_p = seg.get("page_no")
                p_no = int(raw_p) if raw_p is not None else default_page_no
                segments_by_page.setdefault(p_no, []).append(seg)
        else:
            unnumbered_segments = valid_segments

    all_chunks: list[dict[str, Any]] = []
    emitted_seg_pages: set[int] = set()
    used_unnumbered = False

    for offset, page_text in enumerate(text.split("\f")):
        cur_page_no = default_page_no + offset
        page_segs: list[dict[str, Any]] | None = None
        if has_page_nos and cur_page_no in segments_by_page:
            page_segs = segments_by_page[cur_page_no]
            emitted_seg_pages.add(cur_page_no)
        elif not has_page_nos and unnumbered_segments and not used_unnumbered:
            page_segs = unnumbered_segments
            used_unnumbered = True

        if not page_text.strip() and not page_segs:
            continue
        all_chunks.extend(
            chunk_document(
                text=page_text,
                document_id=document_id,
                page_no=cur_page_no,
                max_chars=max_chars,
                filename=filename,
                overlap_chars=overlap_chars,
                provenance=provenance,
                tile_segments=page_segs,
            )
        )

    # Emit any tile_segments targeting page numbers outside the \f split range.
    if has_page_nos:
        for p_no in sorted(segments_by_page):
            if p_no in emitted_seg_pages:
                continue
            all_chunks.extend(
                chunk_document(
                    text="",
                    document_id=document_id,
                    page_no=p_no,
                    max_chars=max_chars,
                    filename=filename,
                    overlap_chars=overlap_chars,
                    provenance=provenance,
                    tile_segments=segments_by_page[p_no],
                )
            )
    return all_chunks


def dispatch_rag_action(action: str, args: dict[str, Any]) -> dict[str, Any]:
    """Dispatch RAG actions backed by durable SQLite FTS5 + float32 vectors + RBAC."""
    from backend.rag.store import (
        backfill_document_embeddings,
        clear_knowledge_base,
        count_documents,
        delete_document,
        fetch_local_embedding,
        fetch_local_embeddings_batch,
        fts_search,
        get_chunk,
        get_document,
        kb_overview,
        kb_stats,
        list_documents,
        load_candidate_chunks,
        normalize_role,
        rag_health,
        resolve_embedding_config,
        upsert_document,
    )

    db_path = args.get("db_path")
    raw_role = str(args.get("user_role") or args.get("role") or "admin")
    norm_role = normalize_role(raw_role)
    embed_model, embed_base_url, embed_api = resolve_embedding_config(args)

    if action == "chunk":
        chunks = chunk_document(
            text=str(args["text"]),
            document_id=str(args["document_id"]),
            page_no=int(args.get("page_no", 1)),
            max_chars=int(args.get("max_chars", 900)),
            filename=str(args.get("filename", "")),
            section_path=str(args.get("section_path", "")),
            overlap_chars=int(args.get("overlap_chars", 80)),
            provenance=args.get("chunk_provenance") if isinstance(args.get("chunk_provenance"), dict) else None,
            tile_segments=args.get("tile_segments"),
        )
        return {
            "chunks": chunks,
            "count": len(chunks),
        }

    if action == "index_doc":
        raw_text = str(args["text"])
        doc_id = str(args["document_id"])
        filename = str(args.get("filename", doc_id))
        chunk_prov = args.get("chunk_provenance")
        chunks = _chunk_multipage_text(
            raw_text,
            doc_id,
            default_page_no=int(args.get("page_no", 1)),
            max_chars=int(args.get("max_chars", 900)),
            filename=filename,
            overlap_chars=int(args.get("overlap_chars", 80)),
            provenance=chunk_prov if isinstance(chunk_prov, dict) else None,
            tile_segments=args.get("tile_segments"),
        )
        embed_flag = bool(args.get("embed", True))
        skip_if_unchanged = bool(args.get("skip_if_unchanged", False))
        embeddings = (
            fetch_local_embeddings_batch(
                [str(c.get("content", "")) for c in chunks],
                base_url=embed_base_url,
                model_id=embed_model,
                embed_api=embed_api,
            )
            if embed_flag and chunks
            else None
        )
        meta = upsert_document(
            doc_id,
            filename,
            raw_text,
            chunks,
            embed=embed_flag,
            embeddings=embeddings,
            embedding_model=embed_model,
            embed_base_url=embed_base_url,
            embed_api=embed_api,
            ocr_doc_id=args.get("ocr_doc_id"),
            blob_sha256=args.get("blob_sha256"),
            chunk_provenance=chunk_prov,
            doc_type=str(args.get("doc_type", "sop")),
            department=str(args.get("department", "general")),
            classification=str(args.get("classification", "internal")),
            allowed_roles=args.get("allowed_roles"),
            source_path=str(args.get("source_path", "")),
            skip_if_unchanged=skip_if_unchanged,
            db_path=db_path,
        )
        return {**meta, "chunks": [] if meta.get("skipped") else chunks}

    if action == "index_file":
        import base64

        from backend.rag.extractors import extract_text_from_bytes

        doc_id = str(args.get("document_id") or args["filename"])
        filename = str(args.get("filename") or doc_id)
        raw_b64 = str(args["content_b64"])
        if "," in raw_b64 and raw_b64.startswith("data:"):
            raw_b64 = raw_b64.split(",", 1)[1]
        data = base64.b64decode(raw_b64)
        blob_sha256 = str(args.get("blob_sha256") or hashlib.sha256(data).hexdigest())
        raw_text, extract_meta = extract_text_from_bytes(filename, data)
        truncated = len(raw_text) > MAX_INDEXED_TEXT_CHARS
        indexed_text = raw_text[:MAX_INDEXED_TEXT_CHARS]
        chunk_prov = args.get("chunk_provenance")
        chunks = _chunk_multipage_text(
            indexed_text,
            doc_id,
            default_page_no=int(args.get("page_no", 1)),
            max_chars=int(args.get("max_chars", 900)),
            filename=filename,
            overlap_chars=int(args.get("overlap_chars", 80)),
            provenance=chunk_prov if isinstance(chunk_prov, dict) else None,
            tile_segments=args.get("tile_segments"),
        )
        embed_flag = bool(args.get("embed", True))
        skip_if_unchanged = bool(args.get("skip_if_unchanged", False))
        embeddings = (
            fetch_local_embeddings_batch(
                [str(c.get("content", "")) for c in chunks],
                base_url=embed_base_url,
                model_id=embed_model,
                embed_api=embed_api,
            )
            if embed_flag and chunks
            else None
        )
        meta = upsert_document(
            doc_id,
            filename,
            indexed_text,
            chunks,
            embed=embed_flag,
            embeddings=embeddings,
            embedding_model=embed_model,
            embed_base_url=embed_base_url,
            embed_api=embed_api,
            ocr_doc_id=args.get("ocr_doc_id"),
            blob_sha256=blob_sha256,
            chunk_provenance=chunk_prov,
            doc_type=str(args.get("doc_type", "sop")),
            department=str(args.get("department", "general")),
            classification=str(args.get("classification", "internal")),
            allowed_roles=args.get("allowed_roles"),
            source_path=str(args.get("source_path", "")),
            skip_if_unchanged=skip_if_unchanged,
            db_path=db_path,
        )
        return {
            **meta,
            **extract_meta,
            "extracted_chars": len(raw_text),
            "truncated": truncated,
            "max_indexed_chars": MAX_INDEXED_TEXT_CHARS,
            "chunks": [] if meta.get("skipped") else chunks,
        }

    if action == "backfill_embeddings":
        return backfill_document_embeddings(
            model_id=embed_model,
            base_url=embed_base_url,
            embed_api=embed_api,
            department=args.get("department"),
            limit=int(args.get("limit", 100)),
            db_path=db_path,
        )

    if action == "list_docs":
        department = args.get("department")
        classification = args.get("classification")
        search = args.get("search")
        limit = int(args["limit"]) if args.get("limit") is not None else None
        offset = int(args.get("offset", 0))
        docs = list_documents(
            role=raw_role,
            department=department,
            classification=classification,
            search=search,
            limit=limit,
            offset=offset,
            db_path=db_path,
        )
        total = count_documents(role=raw_role, department=department, db_path=db_path)
        return {"documents": docs, "count": len(docs), "total": total}

    if action == "get_doc":
        doc = get_document(str(args["document_id"]), role=raw_role, db_path=db_path)
        return {"document": doc, "found": doc is not None}

    if action == "get_chunk":
        chunk = get_chunk(
            str(args["document_id"]),
            str(args["chunk_id"]),
            role=raw_role,
            db_path=db_path,
        )
        return {"chunk": chunk, "found": chunk is not None}

    if action == "stats":
        return kb_stats(role=raw_role, db_path=db_path)

    if action == "rag_health":
        return rag_health(role=raw_role, db_path=db_path)

    if action == "verify_citations":
        return verify_citations(
            str(args.get("answer_text", "")),
            args.get("hits") if isinstance(args.get("hits"), list) else [],
        )

    if action == "kb_overview":
        return kb_overview(
            role=raw_role,
            department=args.get("department"),
            max_groups=int(args.get("max_groups", 20)),
            max_samples_per_group=int(args.get("max_samples_per_group", 5)),
            db_path=db_path,
        )

    if action == "kb_analytics":
        from backend.rag.analytics import analyze_knowledge_base

        return analyze_knowledge_base(
            role=raw_role,
            department=args.get("department"),
            include_documents=bool(args.get("include_documents", True)),
            db_path=db_path,
        )

    if action == "ingest_folder":
        from backend.rag.ingest_queue import ingest_folder

        return ingest_folder(
            folder_path=args["folder_path"],
            department=str(args.get("department", "general")),
            classification=str(args.get("classification", "internal")),
            allowed_roles=args.get("allowed_roles"),
            doc_type=str(args.get("doc_type", "sop")),
            recursive=bool(args.get("recursive", True)),
            embed=bool(args.get("embed", True)),
            ocr_fallback=bool(args.get("ocr_fallback", True)),
            max_files=int(args.get("max_files", 500)),
            user_role=raw_role,
            profile_embed_model=embed_model,
            profile_embed_base_url=embed_base_url,
            profile_embed_api=embed_api,
            profile_ocr_model=args.get("profile_ocr_model"),
            profile_vlm_model=args.get("profile_vlm_model"),
            db_path=db_path,
        )

    if action == "list_jobs":
        from backend.rag.ingest_queue import list_jobs

        return list_jobs(limit=int(args.get("limit", 25)), db_path=db_path)

    if action == "get_job":
        from backend.rag.ingest_queue import get_job

        return get_job(job_id=str(args["job_id"]), db_path=db_path)

    if action == "delete_doc":
        explicit_role = str(args.get("user_role") or args.get("role") or "").strip().lower()
        if explicit_role == "reviewer":
            raise PermissionError("reviewer role cannot delete documents")
        deleted = delete_document(str(args["document_id"]), db_path=db_path)
        return {"document_id": str(args["document_id"]), "deleted": deleted}

    if action == "clear_kb":
        explicit_role = str(args.get("user_role") or args.get("role") or "").strip().lower()
        if explicit_role != "admin":
            raise PermissionError("admin role required to clear the entire knowledge base")
        include_jobs = bool(args.get("include_jobs", True))
        counts = clear_knowledge_base(include_jobs=include_jobs, db_path=db_path)
        return {"cleared": True, **counts}

    if action == "hybrid_search":
        query = str(args.get("query", ""))
        department = args.get("department")
        document_ids = args.get("document_ids")
        top_k = int(args.get("top_k", 8))
        rrf_k = int(args.get("rrf_k", 60))
        min_score = float(args.get("min_score", 0.0))
        min_cosine = float(args.get("min_cosine", 0.15))
        min_bm25 = float(args.get("min_bm25", 1.5))
        enable_rerank = bool(args.get("enable_rerank", True))
        supplied_chunks = args.get("chunks")
        used_fts = False

        if isinstance(supplied_chunks, list) and supplied_chunks:
            chunks = list(supplied_chunks)
            by_id = {str(c["chunk_id"]): c for c in chunks}
            lex_scores = bm25_scores(query, chunks)
        else:
            chunks = load_candidate_chunks(
                role=raw_role,
                department=department,
                document_ids=document_ids,
                include_embeddings=True,
                db_path=db_path,
            )
            by_id = {str(c["chunk_id"]): c for c in chunks}
            fts_hits = fts_search(
                query,
                role=raw_role,
                department=department,
                document_ids=document_ids,
                limit=max(top_k * 5, 50),
                db_path=db_path,
            )
            if fts_hits:
                used_fts = True
                base_scores = {cid: score for cid, score in fts_hits if cid in by_id}
                lex_scores = _apply_tag_boost(base_scores, query, by_id, tag_boost=2.0)
            else:
                lex_scores = bm25_scores(query, chunks)

        lexical_ids = [
            cid
            for cid, score in sorted(
                lex_scores.items(), key=lambda pair: (-pair[1], pair[0])
            )
            if score > 0.0
        ]

        query_embedding = args.get("query_embedding")
        if query_embedding is None and any(c.get("embedding") for c in chunks):
            query_embedding = fetch_local_embedding(
                query,
                base_url=embed_base_url,
                model_id=embed_model,
                embed_api=embed_api,
            )

        vec_scores: dict[str, float] = {}
        vector_ids: list[str] = []
        skipped_dim_mismatch = 0
        skipped_model_mismatch = 0
        if query_embedding is not None:
            q_vec = [float(v) for v in query_embedding]
            q_dim = len(q_vec)
            q_valid = q_dim > 0 and all(math.isfinite(v) for v in q_vec)
            if q_valid:
                for c in chunks:
                    emb = c.get("embedding")
                    if not emb:
                        continue
                    c_model = c.get("embedding_model")
                    if c_model and str(c_model).strip() != embed_model:
                        skipped_model_mismatch += 1
                        continue
                    if len(emb) != q_dim:
                        skipped_dim_mismatch += 1
                        continue
                    cid = str(c["chunk_id"])
                    sim = cosine_similarity(q_vec, [float(v) for v in emb])
                    if math.isfinite(sim):
                        vec_scores[cid] = sim
                # Enforce cosine relevance floor so negative/noise vectors never flood RRF.
                vector_ids = [
                    cid
                    for cid, sim in sorted(
                        vec_scores.items(), key=lambda pair: (-pair[1], pair[0])
                    )
                    if sim >= min_cosine
                ]

        used_vec = bool(vector_ids)
        if used_fts and used_vec:
            search_mode = "fts5_hybrid"
        elif used_fts:
            search_mode = "fts5_lexical"
        elif used_vec:
            search_mode = "bm25_hybrid"
        else:
            search_mode = "bm25_lexical"

        max_per_doc = 2 if top_k >= 4 else max(1, top_k)
        fused_candidates = [
            (cid, score)
            for cid, score in reciprocal_rank_fusion(lexical_ids, vector_ids, k=rrf_k)
            if score >= min_score and cid in by_id
        ]
        selected: list[tuple[str, float]] = []
        deferred: list[tuple[str, float]] = []
        seen_content: set[str] = set()
        doc_counts: dict[str, int] = {}

        for cid, score in fused_candidates:
            chunk = by_id[cid]
            dedup_key = _normalize_dedup_key(str(chunk.get("content", "")))
            if dedup_key in seen_content:
                continue
            doc_id = str(chunk.get("document_id") or "")
            if doc_counts.get(doc_id, 0) >= max_per_doc:
                deferred.append((cid, score))
                continue
            seen_content.add(dedup_key)
            doc_counts[doc_id] = doc_counts.get(doc_id, 0) + 1
            selected.append((cid, score))
            if len(selected) >= top_k:
                break

        if len(selected) < top_k:
            for cid, score in deferred:
                chunk = by_id[cid]
                dedup_key = _normalize_dedup_key(str(chunk.get("content", "")))
                if dedup_key in seen_content:
                    continue
                seen_content.add(dedup_key)
                selected.append((cid, score))
                if len(selected) >= top_k:
                    break

        hits = [
            _build_hit(cid, score, by_id[cid], lex_scores, vec_scores)
            for cid, score in selected
        ]
        if enable_rerank and len(hits) > 1:
            hits = rerank_hits(query, hits, top_k=top_k)

        best_bm25 = max(lex_scores.values(), default=0.0)
        best_cosine = max(vec_scores.values(), default=0.0)
        if not hits:
            low_confidence = True
            abstention_reason: str | None = "no_matching_chunks"
        elif best_cosine < min_cosine and best_bm25 < min_bm25:
            low_confidence = True
            abstention_reason = "below_confidence_threshold"
        else:
            low_confidence = False
            abstention_reason = None

        return {
            "hits": hits,
            "count": len(hits),
            "search_mode": search_mode,
            "role": norm_role,
            "embedding_model": embed_model,
            "skipped_dim_mismatch": skipped_dim_mismatch,
            "skipped_model_mismatch": skipped_model_mismatch,
            "low_confidence": low_confidence,
            "abstention_reason": abstention_reason,
        }

    raise ValueError(f"Unsupported RAG action: {action!r}")


class RagService:
    """Coordinates offline document chunking, local embeddings, and ``kb.search``."""

    def __init__(
        self,
        repository: RagRepository,
        logger: logging.Logger | None = None,
    ) -> None:
        self._repository = repository
        self._logger = logger or logging.getLogger(__name__)

    def ingest_document(
        self,
        request: KbIngestRequest,
        trace_id: str | None = None,
    ) -> str:
        """Chunk extracted markdown preserving tag IDs/tables and embed locally."""
        self._logger.debug("rag.ingest_document requested", extra={"trace_id": trace_id})
        # TODO(M2): Call local embedder role (nomic-embed-text / bge-m3) and store in pgvector.
        raise NotImplementedError("TODO(M2): implement offline KB ingestion")

    def search(
        self,
        query: KbSearchQuery,
        trace_id: str | None = None,
    ) -> list[KbSearchHit]:
        """Execute hybrid BM25 + pgvector Reciprocal Rank Fusion search."""
        self._logger.debug("rag.search requested", extra={"trace_id": trace_id})
        # TODO(M2): Embed query locally and execute hybrid RRF query against PostgreSQL.
        raise NotImplementedError("TODO(M2): implement hybrid BM25 + pgvector search")
