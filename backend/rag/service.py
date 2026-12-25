"""Business logic for semantic chunking, local embedding, and hybrid RRF search."""

from __future__ import annotations

import logging
import math
import re
from collections import Counter
from typing import Any

from backend.rag.repository import RagRepository
from backend.rag.schemas import KbIngestRequest, KbSearchHit, KbSearchQuery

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


def chunk_document(
    text: str,
    document_id: str,
    page_no: int = 1,
    max_chars: int = 900,
) -> list[dict[str, Any]]:
    """Chunk markdown text while keeping headings and table blocks intact.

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
            grouped.append(f"{content}\n\n{next_content}")
            i += 2
        else:
            grouped.append(content)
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

    query_tokens = _tokenize(query)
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


def dispatch_rag_action(action: str, args: dict[str, Any]) -> dict[str, Any]:
    """Dispatch RAG actions backed by optional durable SQLite + local Ollama embeddings."""
    from backend.rag.store import (
        delete_document,
        fetch_local_embedding,
        list_documents,
        load_all_chunks,
        upsert_document,
    )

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
        meta = upsert_document(
            doc_id,
            filename,
            raw_text,
            chunks,
            embed=embed_flag,
            db_path=args.get("db_path"),
        )
        return {**meta, "chunks": chunks}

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
        chunks = chunk_document(
            text=raw_text[:200_000],
            document_id=doc_id,
            page_no=int(args.get("page_no", 1)),
            max_chars=int(args.get("max_chars", 900)),
        )
        embed_flag = bool(args.get("embed", True))
        meta = upsert_document(
            doc_id,
            filename,
            raw_text[:200_000],
            chunks,
            embed=embed_flag,
            db_path=args.get("db_path"),
        )
        return {**meta, **extract_meta, "extracted_chars": len(raw_text), "chunks": chunks}

    if action == "list_docs":
        docs = list_documents(db_path=args.get("db_path"))
        return {"documents": docs, "count": len(docs)}

    if action == "delete_doc":
        deleted = delete_document(str(args["document_id"]), db_path=args.get("db_path"))
        return {"document_id": str(args["document_id"]), "deleted": deleted}

    if action == "hybrid_search":
        query = str(args.get("query", ""))
        supplied_chunks = args.get("chunks")
        chunks = (
            list(supplied_chunks)
            if isinstance(supplied_chunks, list) and supplied_chunks
            else load_all_chunks(db_path=args.get("db_path"))
        )
        top_k = int(args.get("top_k", 8))
        rrf_k = int(args.get("rrf_k", 60))
        query_embedding = args.get("query_embedding")
        if query_embedding is None and any(c.get("embedding") for c in chunks):
            query_embedding = fetch_local_embedding(query)

        by_id = {str(c["chunk_id"]): c for c in chunks}
        lex_scores = bm25_scores(query, chunks)
        lexical_ids = [
            cid
            for cid, _ in sorted(
                lex_scores.items(), key=lambda pair: (-pair[1], pair[0])
            )
        ]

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

        fused = reciprocal_rank_fusion(lexical_ids, vector_ids, k=rrf_k)[:top_k]
        hits = []
        for cid, score in fused:
            chunk = by_id[cid]
            hits.append(
                {
                    "chunk_id": cid,
                    "document_id": chunk.get("document_id"),
                    "page_no": chunk.get("page_no", 1),
                    "content": chunk.get("content", ""),
                    "tags": chunk.get("tags", []),
                    "score": score,
                    "bm25_score": lex_scores.get(cid, 0.0),
                    "vector_score": vec_scores.get(cid, 0.0),
                }
            )
        return {
            "hits": hits,
            "count": len(hits),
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
