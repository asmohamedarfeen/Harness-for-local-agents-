"""Autonomous agent-decided effort and model role auto-router."""

from __future__ import annotations

import re
from pathlib import PurePath
from typing import Any

from backend.core.config import EffortPolicy, WorkbenchConfig
from backend.shared.types import EffortLevel, ModelRole, RoutingDecision, SubtaskSpec

_VISION_EXTENSIONS: frozenset[str] = frozenset(
    {".pdf", ".png", ".jpg", ".jpeg", ".tiff", ".tif", ".bmp", ".webp"}
)

_VISION_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"\bp&id\b", re.IGNORECASE),
    re.compile(r"\bpid\b", re.IGNORECASE),
    re.compile(r"\bscan(?:ned)?\b", re.IGNORECASE),
    re.compile(r"\bocr\b", re.IGNORECASE),
    re.compile(r"\bdrawing\b", re.IGNORECASE),
    re.compile(r"\bdiagram\b", re.IGNORECASE),
    re.compile(r"\bhandwritten\b", re.IGNORECASE),
    re.compile(r"\bimage\b", re.IGNORECASE),
    re.compile(r"\bphoto\b", re.IGNORECASE),
    re.compile(r"\bstamp\b", re.IGNORECASE),
    re.compile(r"\bscreenshot\b", re.IGNORECASE),
)

_CODE_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"\bcode\b", re.IGNORECASE),
    re.compile(r"\bpython\b", re.IGNORECASE),
    re.compile(r"\bscript\b", re.IGNORECASE),
    re.compile(r"\bdebug\b", re.IGNORECASE),
    re.compile(r"\bbugfix\b", re.IGNORECASE),
    re.compile(r"\brefactor\b", re.IGNORECASE),
    re.compile(r"\bimplement\b", re.IGNORECASE),
    re.compile(r"\bfunction\b", re.IGNORECASE),
    re.compile(r"\bclass\b", re.IGNORECASE),
    re.compile(r"\bunit\s*test\b", re.IGNORECASE),
    re.compile(r"\bpytest\b", re.IGNORECASE),
    re.compile(r"\bsql\b", re.IGNORECASE),
    re.compile(r"\bcalc(?:ulate|ulation)?\b", re.IGNORECASE),
    re.compile(r"\bformula\b", re.IGNORECASE),
    re.compile(r"\bmath\b", re.IGNORECASE),
    re.compile(r"\bcorrosion\b", re.IGNORECASE),
    re.compile(r"\bthickness\b", re.IGNORECASE),
    re.compile(r"\bpressure[\s-]*drop\b", re.IGNORECASE),
    re.compile(r"\bxlsx\b", re.IGNORECASE),
    re.compile(r"\bexcel\b", re.IGNORECASE),
    re.compile(r"\bopenpyxl\b", re.IGNORECASE),
)

_PLANNER_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"\bplan(?:ning)?\b", re.IGNORECASE),
    re.compile(r"\barchitect(?:ure)?\b", re.IGNORECASE),
    re.compile(r"\bdesign\b", re.IGNORECASE),
    re.compile(r"\bapproval[\s_-]*note\b", re.IGNORECASE),
    re.compile(r"\bdocx\b", re.IGNORECASE),
    re.compile(r"\breport\b", re.IGNORECASE),
    re.compile(r"\bdeliverable\b", re.IGNORECASE),
    re.compile(r"\breview\b", re.IGNORECASE),
    re.compile(r"\baudit\b", re.IGNORECASE),
    re.compile(r"\bsecurity\b", re.IGNORECASE),
    re.compile(r"\bcompliance\b", re.IGNORECASE),
    re.compile(r"\bmulti[\s-]*step\b", re.IGNORECASE),
    re.compile(r"\bsynthesiz(?:e|is)\b", re.IGNORECASE),
    re.compile(r"\binspection\b", re.IGNORECASE),
    re.compile(r"\bcompare\b", re.IGNORECASE),
    re.compile(r"\banalyz(?:e|is)\b", re.IGNORECASE),
    re.compile(r"\brecommend(?:ation)?s?\b", re.IGNORECASE),
)

_FAST_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"\blookup\b", re.IGNORECASE),
    re.compile(r"\bsummariz(?:e|y)\b", re.IGNORECASE),
    re.compile(r"\bclassify\b", re.IGNORECASE),
    re.compile(r"\bformat\b", re.IGNORECASE),
    re.compile(r"\brename\b", re.IGNORECASE),
    re.compile(r"\bjson[\s_-]*fix\b", re.IGNORECASE),
    re.compile(r"\bfix\s+json\b", re.IGNORECASE),
    re.compile(r"\bsearch\b", re.IGNORECASE),
    re.compile(r"\bextract\s+title\b", re.IGNORECASE),
    re.compile(r"\bquick\b", re.IGNORECASE),
    re.compile(r"\blist\b", re.IGNORECASE),
    re.compile(r"\btag\b", re.IGNORECASE),
)


def _matched_keywords(text: str, patterns: tuple[re.Pattern[str], ...]) -> list[str]:
    hits: list[str] = []
    for pattern in patterns:
        match = pattern.search(text)
        if match:
            hits.append(match.group(0).lower())
    return hits


def _detect_vision_attachments(attachments: tuple[str, ...]) -> list[str]:
    matched: list[str] = []
    for item in attachments:
        lower = item.lower()
        suffix = PurePath(lower).suffix
        if suffix in _VISION_EXTENSIONS or any(
            token in lower for token in ("p&id", "pid", "scan", "drawing")
        ):
            matched.append(item)
    return matched


class EffortAutoRouter:
    """Deterministically chooses ``LOW`` vs ``MEDIUM`` effort and optimal local ``ModelRole``.

    Design principles:
    - Simple, unambiguous tasks stay on ``EffortLevel.LOW`` with the ``FAST`` model role.
    - Multimodal attachments, code/math/Excel, architecture, deliverables, or complex
      overrides escalate automatically to ``EffortLevel.MEDIUM`` with the best specialist role.
    - Every decision carries ``reason``, ``confidence``, and ``signals`` for instant debugging.
    """

    def __init__(
        self,
        config: WorkbenchConfig,
        *,
        policy: EffortPolicy | None = None,
    ) -> None:
        self.config = config
        self.policy = policy or config.effort

    def _model_id_for(self, role: ModelRole) -> str:
        return self.config.get_model(role).model_id

    def _budgets_for(self, effort: EffortLevel) -> tuple[int, int, float]:
        if effort == EffortLevel.LOW:
            return (
                self.policy.low_max_turns,
                self.policy.low_token_budget,
                self.policy.low_timeout_s,
            )
        return (
            self.policy.medium_max_turns,
            self.policy.medium_token_budget,
            self.policy.medium_timeout_s,
        )

    def _extract_signals(self, subtask: SubtaskSpec) -> dict[str, Any]:
        prompt = subtask.prompt or ""
        vision_attachments = _detect_vision_attachments(subtask.attachments)
        vision_hits = _matched_keywords(prompt, _VISION_PATTERNS)
        code_hits = _matched_keywords(prompt, _CODE_PATTERNS)
        planner_hits = _matched_keywords(prompt, _PLANNER_PATTERNS)
        fast_hits = _matched_keywords(prompt, _FAST_PATTERNS)

        return {
            "prompt_chars": len(prompt),
            "attachment_count": len(subtask.attachments),
            "vision_attachments": vision_attachments,
            "vision_hits": vision_hits,
            "code_hits": code_hits,
            "planner_hits": planner_hits,
            "fast_hits": fast_hits,
            "has_tools": subtask.has_tools,
            "is_complex_override": subtask.is_complex_override,
            "preferred_role": subtask.preferred_role.value if subtask.preferred_role else None,
            "effort_hint": subtask.effort_hint.value if subtask.effort_hint else None,
            "allow_hint_override": self.policy.allow_hint_override,
        }

    def decide(self, subtask: SubtaskSpec) -> RoutingDecision:
        """Analyze ``subtask`` and emit a fully explained ``RoutingDecision``."""
        signals = self._extract_signals(subtask)
        vision_attachments: list[str] = signals["vision_attachments"]
        vision_hits: list[str] = signals["vision_hits"]
        code_hits: list[str] = signals["code_hits"]
        planner_hits: list[str] = signals["planner_hits"]
        fast_hits: list[str] = signals["fast_hits"]
        prompt_chars: int = signals["prompt_chars"]

        # 1. Multimodal attachments always route to VISION at MEDIUM effort.
        if vision_attachments or (
            subtask.preferred_role == ModelRole.VISION
            and (subtask.attachments or vision_hits)
        ):
            effort = EffortLevel.MEDIUM
            role = ModelRole.VISION
            reason = (
                f"Detected multimodal/vision inputs ({len(vision_attachments)} attachment(s), "
                f"keywords={vision_hits or ['preferred_role']})"
            )
            confidence = 0.96 if vision_attachments else 0.88

        # 2. Explicit vision text cue even without an attachment yet.
        elif vision_hits and not code_hits:
            effort = EffortLevel.MEDIUM
            role = ModelRole.VISION
            reason = f"Vision/OCR task cues detected: {vision_hits}"
            confidence = min(0.92, 0.72 + 0.06 * len(vision_hits))

        # 3. Complex override forces MEDIUM effort on best specialist role.
        elif subtask.is_complex_override:
            effort = EffortLevel.MEDIUM
            if code_hits and len(code_hits) >= len(planner_hits):
                role = ModelRole.CODER
            elif subtask.preferred_role and subtask.preferred_role != ModelRole.FAST:
                role = subtask.preferred_role
            else:
                role = ModelRole.PLANNER
            reason = "Explicit is_complex_override flag requested MEDIUM effort"
            confidence = 0.95

        # 4. Code / debugging / calculation / XLSX tasks.
        elif code_hits and len(code_hits) >= len(planner_hits):
            effort = EffortLevel.MEDIUM
            role = ModelRole.CODER
            reason = f"Code/calculation signals detected: {code_hits}"
            confidence = min(0.95, 0.72 + 0.06 * len(code_hits))

        # 5. Planning / architecture / approval note / DOCX / security / multi-step reasoning.
        elif planner_hits:
            effort = EffortLevel.MEDIUM
            role = ModelRole.PLANNER
            reason = f"Reasoning/deliverable signals detected: {planner_hits}"
            confidence = min(0.94, 0.70 + 0.06 * len(planner_hits))

        # 6. Respect non-fast preferred_role when explicitly requested.
        elif subtask.preferred_role == ModelRole.EMBEDDER:
            effort = EffortLevel.LOW
            role = ModelRole.EMBEDDER
            reason = "Preferred role is embedder for local vector indexing"
            confidence = 0.92

        elif subtask.preferred_role in {ModelRole.CODER, ModelRole.PLANNER, ModelRole.VISION}:
            effort = EffortLevel.MEDIUM
            role = subtask.preferred_role
            reason = f"Honored explicit specialist preferred_role='{role.value}'"
            confidence = 0.80

        # 7. Unambiguous fast lookup / format / classify / rename / json fix / summary.
        elif fast_hits and prompt_chars <= 600 and not subtask.has_tools:
            effort = EffortLevel.LOW
            role = ModelRole.FAST
            reason = f"Simple fast-path signals detected: {fast_hits}"
            confidence = min(0.92, 0.72 + 0.05 * len(fast_hits))

        # 8. Long prompts or tool-enabled open-ended prompts escalate safely to MEDIUM planner.
        elif prompt_chars > 600 or subtask.has_tools:
            effort = EffortLevel.MEDIUM
            role = ModelRole.PLANNER
            reason = (
                "Long or tool-enabled prompt routed to MEDIUM planner "
                f"(chars={prompt_chars}, has_tools={subtask.has_tools})"
            )
            confidence = 0.68

        # 9. Default for short, simple prompts without specialist signals.
        else:
            effort = EffortLevel.LOW
            role = ModelRole.FAST
            reason = "Short unambiguous prompt with no heavy reasoning signals"
            confidence = 0.65

        # Optional hint override policy: by default hints are recorded as signals only.
        if subtask.effort_hint is not None and self.policy.allow_hint_override:
            if subtask.effort_hint != effort:
                original = effort
                effort = subtask.effort_hint
                if effort == EffortLevel.MEDIUM and role == ModelRole.FAST:
                    role = ModelRole.CODER if code_hits else ModelRole.PLANNER
                elif effort == EffortLevel.LOW and role not in {ModelRole.EMBEDDER, ModelRole.VISION}:
                    role = ModelRole.FAST
                signals["hint_override_applied"] = f"{original.value}->{effort.value}"
                reason = f"{reason}; hint override applied ({original.value}->{effort.value})"

        max_turns, token_budget, timeout_s = self._budgets_for(effort)
        can_escalate = effort == EffortLevel.LOW and role != ModelRole.EMBEDDER

        return RoutingDecision(
            effort=effort,
            model_role=role,
            model_id=self._model_id_for(role),
            reason=reason,
            confidence=confidence,
            signals=signals,
            can_escalate=can_escalate,
            max_turns=max_turns,
            token_budget=token_budget,
            timeout_s=timeout_s,
            escalated_from=None,
        )

    def should_escalate(
        self,
        decision: RoutingDecision,
        *,
        failure_count: int,
        last_confidence: float | None = None,
        last_error: str | None = None,
    ) -> tuple[bool, str]:
        """Return ``(True, reason)`` when a ``LOW`` effort attempt should escalate to ``MEDIUM``."""
        if not decision.can_escalate or decision.effort != EffortLevel.LOW:
            return False, "decision is not eligible for escalation"

        if failure_count >= self.policy.escalate_after_failures:
            detail = f" ({last_error})" if last_error else ""
            return (
                True,
                f"LOW effort reached failure threshold ({failure_count}/"
                f"{self.policy.escalate_after_failures}){detail}",
            )

        if last_confidence is not None and last_confidence < self.policy.low_confidence_threshold:
            return (
                True,
                f"LOW effort confidence {last_confidence:.2f} below threshold "
                f"{self.policy.low_confidence_threshold:.2f}",
            )

        return False, "no escalation trigger met"

    def escalate(
        self,
        decision: RoutingDecision,
        reason: str,
        subtask: SubtaskSpec,
    ) -> RoutingDecision:
        """Upgrade a ``LOW`` effort decision to ``MEDIUM`` with the best specialist role."""
        if decision.effort != EffortLevel.LOW:
            return decision

        signals = self._extract_signals(subtask)
        if signals["vision_attachments"] or signals["vision_hits"]:
            target_role = ModelRole.VISION
        elif signals["code_hits"]:
            target_role = ModelRole.CODER
        else:
            target_role = ModelRole.PLANNER

        max_turns, token_budget, timeout_s = self._budgets_for(EffortLevel.MEDIUM)
        merged_signals = dict(decision.signals)
        merged_signals["escalation_reason"] = reason
        merged_signals["escalated_from_role"] = decision.model_role.value

        return RoutingDecision(
            effort=EffortLevel.MEDIUM,
            model_role=target_role,
            model_id=self._model_id_for(target_role),
            reason=f"Escalated LOW->MEDIUM ({target_role.value}): {reason}",
            confidence=max(decision.confidence, 0.85),
            signals=merged_signals,
            can_escalate=False,
            max_turns=max_turns,
            token_budget=token_budget,
            timeout_s=timeout_s,
            escalated_from=EffortLevel.LOW,
        )
