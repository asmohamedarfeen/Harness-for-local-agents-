"""Pure-stdlib overlapping P&ID tile planner and instrument tag deduplicator."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any


@dataclass(slots=True)
class TileBox:
    """Pixel-space bounding box for a single overlapping P&ID tile."""

    tile_id: str
    x: int
    y: int
    width: int
    height: int
    row: int
    col: int


@dataclass(slots=True)
class TagDetection:
    """Single instrument or equipment tag detection from a P&ID tile."""

    tag: str
    tile_id: str
    x: float
    y: float
    confidence: float


def _axis_starts(length: int, tile_size: int, step: int) -> list[int]:
    """Return sorted tile origin coordinates that cover ``[0, length)`` with no gaps."""
    if length <= tile_size:
        return [0]

    starts: list[int] = []
    pos = 0
    while pos + tile_size < length:
        starts.append(pos)
        pos += step

    last = length - tile_size
    if not starts or starts[-1] != last:
        starts.append(last)
    return starts


def compute_overlapping_tiles(
    image_width: int,
    image_height: int,
    tile_size: int = 1024,
    overlap_ratio: float = 0.15,
) -> list[TileBox]:
    """Compute overlapping square tiles guaranteeing full coverage with zero gaps.

    Args:
        image_width: Source image width in pixels (must be > 0).
        image_height: Source image height in pixels (must be > 0).
        tile_size: Target tile edge length in pixels (must be > 0).
        overlap_ratio: Fractional overlap between adjacent tiles in ``[0.0, 1.0)``.

    Returns:
        Row-major list of ``TileBox`` objects covering the entire image.

    Raises:
        ValueError: If image dimensions, tile size, or overlap ratio are invalid.
    """
    if image_width <= 0 or image_height <= 0:
        raise ValueError(
            f"Image dimensions must be positive, got {image_width}x{image_height}"
        )
    if tile_size <= 0:
        raise ValueError(f"tile_size must be positive, got {tile_size}")
    if not (0.0 <= overlap_ratio < 1.0):
        raise ValueError(
            f"overlap_ratio must be in [0.0, 1.0), got {overlap_ratio}"
        )

    overlap_px = int(round(tile_size * overlap_ratio))
    step = max(1, tile_size - overlap_px)

    x_starts = _axis_starts(image_width, tile_size, step)
    y_starts = _axis_starts(image_height, tile_size, step)
    eff_width = min(tile_size, image_width)
    eff_height = min(tile_size, image_height)

    tiles: list[TileBox] = []
    for row, y in enumerate(y_starts):
        for col, x in enumerate(x_starts):
            tiles.append(
                TileBox(
                    tile_id=f"r{row:02d}_c{col:02d}",
                    x=x,
                    y=y,
                    width=eff_width,
                    height=eff_height,
                    row=row,
                    col=col,
                )
            )
    return tiles


def tile_coord_metadata(tile: TileBox) -> dict[str, Any]:
    """Return JSON-serializable coordinate and bounding-box metadata for a tile."""
    return {
        "tile_id": tile.tile_id,
        "x": tile.x,
        "y": tile.y,
        "width": tile.width,
        "height": tile.height,
        "row": tile.row,
        "col": tile.col,
        "bbox": [tile.x, tile.y, tile.x + tile.width, tile.y + tile.height],
    }


def deduplicate_tags(detections: list[TagDetection]) -> list[dict]:
    """Deduplicate instrument tags across overlapping tiles.

    Groups detections by normalized uppercase tag name, retains the highest-
    confidence entry's coordinates/confidence, and collects sorted unique
    ``tile_ids`` for provenance tracking.
    """
    best_by_tag: dict[str, TagDetection] = {}
    tiles_by_tag: dict[str, set[str]] = {}

    for det in detections:
        normalized = det.tag.strip().upper()
        if not normalized:
            continue

        tiles_by_tag.setdefault(normalized, set()).add(det.tile_id)
        current = best_by_tag.get(normalized)
        if current is None or det.confidence > current.confidence:
            best_by_tag[normalized] = TagDetection(
                tag=normalized,
                tile_id=det.tile_id,
                x=det.x,
                y=det.y,
                confidence=det.confidence,
            )

    results: list[dict] = []
    for tag in sorted(best_by_tag):
        best = best_by_tag[tag]
        results.append(
            {
                "tag": tag,
                "x": best.x,
                "y": best.y,
                "confidence": best.confidence,
                "tile_id": best.tile_id,
                "tile_ids": sorted(tiles_by_tag[tag]),
            }
        )
    return results
