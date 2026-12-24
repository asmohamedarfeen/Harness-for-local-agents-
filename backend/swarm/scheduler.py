"""Hardware-aware swarm batch scheduler preventing VRAM thrashing and write races."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from backend.core.config import WorkbenchConfig
from backend.shared.types import (
    AccessMode,
    ModelRole,
    RoutingDecision,
    SubtaskSpec,
    SwapPolicy,
)

# Optimal execution order on single-active-heavy hardware:
# run all vision/OCR passes first, unload VLM once, then plan -> code -> fast -> embed.
_SINGLE_HEAVY_ROLE_ORDER: tuple[ModelRole, ...] = (
    ModelRole.VISION,
    ModelRole.PLANNER,
    ModelRole.CODER,
    ModelRole.FAST,
    ModelRole.EMBEDDER,
)


@dataclass(slots=True)
class ExecutionBatch:
    """Contiguous execution batch produced by ``SwarmScheduler``."""

    batch_index: int
    access_mode: AccessMode
    subtasks: list[SubtaskSpec] = field(default_factory=list)
    role_group: ModelRole | None = None
    parallel: bool = True

    def to_dict(self) -> dict[str, Any]:
        """Serialize this batch for ``explain_plan`` and debug logs."""
        return {
            "batch_index": self.batch_index,
            "access_mode": self.access_mode.value,
            "role_group": self.role_group.value if self.role_group else None,
            "parallel": self.parallel,
            "subtask_ids": [item.id for item in self.subtasks],
            "size": len(self.subtasks),
        }


class SwarmScheduler:
    """Partitions subtasks into hardware-aware parallel read batches and serial write batches."""

    def __init__(self, config: WorkbenchConfig) -> None:
        self.config = config

    def plan_batches(
        self,
        subtasks: list[SubtaskSpec],
        decisions: dict[str, RoutingDecision],
    ) -> list[ExecutionBatch]:
        """Build ordered ``ExecutionBatch`` instances respecting swap policy and access mode.

        Rules:
        - ``READ_SAFE`` subtasks run before ``MUTATING`` subtasks.
        - On ``CONCURRENT_RESIDENT`` profiles (``cuda-48gb``, ``cuda-80gb``), all ``READ_SAFE``
          subtasks are grouped into one parallel batch for maximum multi-model throughput.
        - On ``SINGLE_ACTIVE_HEAVY`` profiles (``metal-24gb``, ``cuda-24gb``), ``READ_SAFE``
          subtasks are grouped by ``ModelRole`` in order ``VISION -> PLANNER -> CODER -> FAST``
          (then ``EMBEDDER``) to eliminate VRAM swap thrashing.
        - ``MUTATING`` subtasks are always scheduled as serial single-item batches at the end,
          preserving their original input order.
        """
        reads = [item for item in subtasks if item.access_mode == AccessMode.READ_SAFE]
        writes = [item for item in subtasks if item.access_mode == AccessMode.MUTATING]
        batches: list[ExecutionBatch] = []

        if reads:
            if self.config.hardware.swap_policy == SwapPolicy.CONCURRENT_RESIDENT:
                batches.append(
                    ExecutionBatch(
                        batch_index=len(batches),
                        access_mode=AccessMode.READ_SAFE,
                        subtasks=reads,
                        role_group=None,
                        parallel=len(reads) > 1,
                    )
                )
            else:
                grouped: dict[ModelRole, list[SubtaskSpec]] = {
                    role: [] for role in _SINGLE_HEAVY_ROLE_ORDER
                }
                for item in reads:
                    role = decisions[item.id].model_role
                    grouped.setdefault(role, []).append(item)

                for role in _SINGLE_HEAVY_ROLE_ORDER:
                    group_items = grouped.get(role, [])
                    if not group_items:
                        continue
                    batches.append(
                        ExecutionBatch(
                            batch_index=len(batches),
                            access_mode=AccessMode.READ_SAFE,
                            subtasks=group_items,
                            role_group=role,
                            parallel=len(group_items) > 1,
                        )
                    )

        for item in writes:
            batches.append(
                ExecutionBatch(
                    batch_index=len(batches),
                    access_mode=AccessMode.MUTATING,
                    subtasks=[item],
                    role_group=decisions[item.id].model_role,
                    parallel=False,
                )
            )

        return batches

    def estimate_model_swaps(
        self,
        batches: list[ExecutionBatch],
        decisions: dict[str, RoutingDecision],
    ) -> int:
        """Estimate heavy-model swaps required to execute ``batches`` on this profile."""
        if self.config.hardware.swap_policy == SwapPolicy.CONCURRENT_RESIDENT:
            return 0

        active_heavy: str | None = None
        swaps = 0
        for batch in batches:
            for item in batch.subtasks:
                decision = decisions[item.id]
                spec = self.config.get_model(decision.model_role)
                if not spec.is_heavy:
                    continue
                if active_heavy is not None and active_heavy != spec.model_id:
                    swaps += 1
                active_heavy = spec.model_id
        return swaps
