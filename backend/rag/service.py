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

EQUIPMENT_TAG_PATTERN = re.compile(r"\b[A-Z]{2,4}-\d{2,4}[A-Z]?\b")
_TOKEN_PATTERN = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")


def extract_equipment_tags(text: str) -> list[str]:
    """Extract sorted unique equipment tags and SOP IDs matching ``XX-123`` style."""
    return sorted(set(EQUIPMENT_TAG_PATTERN.findall(text)))


def _is_table_line(line: str) -> bool:
    stripped = line.strip()
    return stripped.startswith("|") and stripped.count("|") >= 2


def _is_heading_line(line: str) -> bool:
    stripped = line.strip()
    return stripped.startswith("#") and " " in stripped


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


def _split_oversize_block(block: str, max_chars: int) -> list[str]:
    """Split a single block exceeding ``max_chars`` on natural boundaries."""
    if len(block) <= max_chars:
        return [block]

    parts: list[str] = []
    remaining = block.strip()
    while len(remaining) > max_chars:
        window = remaining[:max_chars]
        split_at = -1

        # Prefer newline boundary in the second half of the window.
        nl_idx = window.rfind("\n")
        if nl_idx >= max_chars // 3:
            split_at = nl_idx

        # Next prefer sentence boundary ('. ', '? ', '! ').
        if split_at == -1:
            for sep in (". ", "? ", "! "):
                idx = window.rfind(sep)
                if idx >= max_chars // 3:
                    split_at = max(split_at, idx + 1)

        # Next prefer whitespace boundary.
        if split_at == -1:
            sp_idx = window.rfind(" ")
            if sp_idx > 0:
                split_at = sp_idx

        # Last resort: hard cut at max_chars.
        if split_at <= 0:
            split_at = max_chars

        piece = remaining[:split_at].rstrip()
        if piece:
            parts.append(piece)
        remaining = remaining[split_at:].lstrip()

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


def chunk_document(
    text: str,
    document_id: str,
    page_no: int = 1,
    max_chars: int = 900,
) -> list[dict[str, Any]]:
    """Chunk markdown text while keeping headings and table blocks intact.

    Single blocks larger than ``max_chars`` are split on newline, sentence, or
    whitespace boundaries so embeddings do not suffer silent truncation.
    Extracts equipment tags and SOP IDs matching
    ``\\b[A-Z]{2,4}-\\d{2,4}[A-Z]?\\b`` for each emitted chunk.
    """
    if max_chars <= 0:
        raise ValueError(f"max_chars must be positive, got {max_chars}")
    if not text or not text.strip():
        return []

    blocks = _split_into_blocks(text)
    if not blocks:
        return []

    # Attach each heading to its immediately following block so section context stays with tables.
    grouped: list[str] = []
    i = 0
    while i < len(blocks):
        kind, content = blocks[i]
        if kind == "heading" and i + 1 < len(blocks):
            _, next_content = blocks[i + 1]
            grouped.extend(_split_oversize_block(f"{content}\n\n{next_content}", max_chars))
            i += 2
        else:
            grouped.extend(_split_oversize_block(content, max_chars))
            i += 1

    merged_texts: list[str] = []
    current = ""
    for block in grouped:
        if not current:
            current = block
            continue
        candidate = f"{current}\n\n{block}"
        if len(candidate) <= max_chars:
            current = candidate
        else:
            merged_texts.append(current)
            current = block
    if current:
        merged_texts.append(current)

    chunks: list[dict[str, Any]] = []
    for idx, content in enumerate(merged_texts):
        chunks.append(
            {
                "chunk_id": f"{document_id}_p{page_no}_c{idx:03d}",
                "document_id": document_id,
                "page_no": page_no,
                "content": content,
                "tags": extract_equipment_tags(content),
            }
        )
    return chunks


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
        tok for tok in _tokenize(query) if len(tok) > 1 and tok not in STOPWORDS
    ]
    query_tags = set(EQUIPMENT_TAG_PATTERN.findall(query))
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
        chunk_tags = set(chunk.get("tags") or extract_equipment_tags(content))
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
                if tag in chunk_tags or tag in content:
                    score += tag_boost

        scores[cid] = score

    return scores


def cosine_similarity(a: list[float], b: list[float]) -> float:
    """Compute cosine similarity between two vectors, handling zero vectors safely."""
    if len(a) != len(b):
        raise ValueError(f"Vector length mismatch: {len(a)} != {len(b)}")
    if not a:
        return 0.0

    dot = sum(x * y for x, y in zip(a, b))
    norm_a = math.sqrt(sum(x * x for x in a))
    norm_b = math.sqrt(sum(y * y for y in b))
    if norm_a == 0.0 or norm_b == 0.0:
        return 0.0
    return dot / (norm_a * norm_b)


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
    """Boost lexical scores by ``tag_boost`` for each exact equipment tag match."""
    query_tags = set(EQUIPMENT_TAG_PATTERN.findall(query))
    if not query_tags:
        return scores
    boosted = dict(scores)
    for cid, chunk in by_id.items():
        content = str(chunk.get("content", ""))
        chunk_tags = set(chunk.get("tags") or extract_equipment_tags(content))
        bonus = sum(tag_boost for tag in query_tags if tag in chunk_tags or tag in content)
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
    return {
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


def dispatch_rag_action(action: str, args: dict[str, Any]) -> dict[str, Any]:
    """Dispatch RAG actions backed by durable SQLite FTS5 + float32 vectors + RBAC."""
    from backend.rag.store import (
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
        upsert_document,
    )

    db_path = args.get("db_path")
    raw_role = str(args.get("user_role") or args.get("role") or "admin")
    norm_role = normalize_role(raw_role)

    if action == "chunk":
        chunks = chunk_document(
            text=str(args["text"]),
            document_id=str(args["document_id"]),
            page_no=int(args.get("page_no", 1)),
            max_chars=int(args.get("max_chars", 900)),
        )
        return {
            "chunks": chunks,
            "count": len(chunks),
        }

    if action == "index_doc":
        raw_text = str(args["text"])
        doc_id = str(args["document_id"])
        filename = str(args.get("filename", doc_id))
        chunks = chunk_document(
            text=raw_text,
            document_id=doc_id,
            page_no=int(args.get("page_no", 1)),
            max_chars=int(args.get("max_chars", 900)),
        )
        embed_flag = bool(args.get("embed", True))
        skip_if_unchanged = bool(args.get("skip_if_unchanged", False))
        embeddings = (
            fetch_local_embeddings_batch([str(c.get("content", "")) for c in chunks])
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
        raw_text, extract_meta = extract_text_from_bytes(filename, data)
        indexed_text = raw_text[:200_000]
        chunks = chunk_document(
            text=indexed_text,
            document_id=doc_id,
            page_no=int(args.get("page_no", 1)),
            max_chars=int(args.get("max_chars", 900)),
        )
        embed_flag = bool(args.get("embed", True))
        skip_if_unchanged = bool(args.get("skip_if_unchanged", False))
        embeddings = (
            fetch_local_embeddings_batch([str(c.get("content", "")) for c in chunks])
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
            "chunks": [] if meta.get("skipped") else chunks,
        }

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
            query_embedding = fetch_local_embedding(query)

        vec_scores: dict[str, float] = {}
        vector_ids: list[str] = []
        if query_embedding is not None:
            q_vec = [float(v) for v in query_embedding]
            for c in chunks:
                emb = c.get("embedding")
                if emb:
                    cid = str(c["chunk_id"])
                    vec_scores[cid] = cosine_similarity(
                        q_vec, [float(v) for v in emb]
                    )
            vector_ids = [
                cid
                for cid, _ in sorted(
                    vec_scores.items(), key=lambda pair: (-pair[1], pair[0])
                )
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
        return {
            "hits": hits,
            "count": len(hits),
            "search_mode": search_mode,
            "role": norm_role,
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
