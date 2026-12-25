import { useCallback, useEffect, useMemo, useState } from "react";
import { Badge } from "../components/Badge";
import { CpuIcon, RefreshIcon } from "../components/Icons";
import { getModels } from "../services/api";
import type { LocalModelSpec, ModelsStatus } from "../types/api";

const LOCAL_STACK: LocalModelSpec[] = [
  {
    role: "planner · coder · vision",
    modelId: "qwen3.5:9b",
    sizeLabel: "7.6 GB",
    contextLimit: "24,576",
    capabilities: ["Vision", "Tools", "GBNF"],
    isHeavy: true,
    purpose: "Primary model for multi-step planning, tool calling, code gen, and P&IDs.",
  },
  {
    role: "fast · router",
    modelId: "qwen3.5:4b",
    sizeLabel: "4.0 GB",
    contextLimit: "16,384",
    capabilities: ["Vision", "Tools", "Think: Off"],
    isHeavy: false,
    purpose: "Low-latency task routing, classification, and document summaries.",
  },
  {
    role: "ocr",
    modelId: "glm-ocr:q8_0",
    sizeLabel: "1.8 GB",
    contextLimit: "16,384",
    capabilities: ["OCR", "Tables", "LaTeX"],
    isHeavy: false,
    purpose: "Structure-first extraction for scanned PDFs, receipts, and inspection reports.",
  },
  {
    role: "embedder",
    modelId: "nomic-embed-text",
    sizeLabel: "274 MB",
    contextLimit: "8,192",
    capabilities: ["768-dim", "RAG"],
    isHeavy: false,
    purpose: "Local semantic vector index for SOPs and technical manuals.",
  },
  {
    role: "heavy (mac optional)",
    modelId: "gemma4:26b",
    sizeLabel: "16.0 GB",
    contextLimit: "24,576",
    capabilities: ["MoE 3.8B Active", "Vision", "Tools"],
    isHeavy: true,
    purpose: "Optional swap-in tier on Mac M4 24 GB for hard reasoning and complex drawings.",
  },
];

const SEGMENT_COLORS = ["#1b5073", "#23533a", "#7a5200", "#5c5950", "#8c2624"];

function parseSizeGb(label: string): number {
  const m = /^([\d.]+)\s*(GB|MB)$/i.exec(label.trim());
  if (!m) return 0;
  const val = Number(m[1]);
  if (!Number.isFinite(val)) return 0;
  return m[2].toUpperCase() === "MB" ? val / 1024 : val;
}

function deriveCeilingGb(profileId: string): number {
  const match = /(\d+)\s*gb/i.exec(profileId);
  if (match) {
    const parsed = Number(match[1]);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 24;
}

export function ModelsPage() {
  const [status, setStatus] = useState<ModelsStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [hoveredModelId, setHoveredModelId] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setError("");
    setLoading(true);
    try {
      const data = await getModels();
      setStatus(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load model status.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const profileId = status?.profile_id || "metal-24gb";
  const ceilingGb = useMemo(() => deriveCeilingGb(profileId), [profileId]);
  const loadedSet = useMemo(
    () => new Set(status?.loaded_heavy_models ?? []),
    [status],
  );

  const maxModelGb = useMemo(
    () => Math.max(...LOCAL_STACK.map((m) => parseSizeGb(m.sizeLabel)), 1),
    [],
  );

  // Build VRAM allocation segments honestly: resident models if reported,
  // otherwise clearly labeled default installed tier preview.
  const hasLiveResident = loadedSet.size > 0;
  const allocation = useMemo(() => {
    const sourceModels = hasLiveResident
      ? LOCAL_STACK.filter((m) => loadedSet.has(m.modelId))
      : LOCAL_STACK.filter((m) => m.modelId !== "gemma4:26b");

    let cursorGb = 0;
    const segments = sourceModels.map((m, idx) => {
      const sizeGb = parseSizeGb(m.sizeLabel);
      const startGb = cursorGb;
      cursorGb += sizeGb;
      return {
        model: m,
        sizeGb,
        startGb,
        endGb: cursorGb,
        color: SEGMENT_COLORS[idx % SEGMENT_COLORS.length],
      };
    });

    // Include any loaded model id not in LOCAL_STACK without guessing size
    const extraLoaded = hasLiveResident
      ? Array.from(loadedSet).filter(
          (id) => !LOCAL_STACK.some((m) => m.modelId === id),
        )
      : [];

    const usedGb = cursorGb;
    const headroomGb = Math.max(0, ceilingGb - usedGb);
    const overBudget = usedGb > ceilingGb;
    return { segments, usedGb, headroomGb, overBudget, extraLoaded };
  }, [hasLiveResident, loadedSet, ceilingGb]);

  const hoveredSeg = allocation.segments.find(
    (s) => s.model.modelId === hoveredModelId,
  );

  const barWidth = 760;
  const barHeight = 36;
  const scaleDenom = Math.max(ceilingGb, allocation.usedGb, 1);

  return (
    <div className="space-y-8">
      <header className="animate-enter flex flex-wrap items-end justify-between gap-4">
        <div className="space-y-2">
          <h1 className="font-editorial text-[34px] leading-tight text-[#141310]">
            Models &amp; Hardware
          </h1>
          <p className="max-w-2xl text-[14px] text-[#5c5950]">
            Local Ollama registry and VRAM-aware residency policy across Metal
            and CUDA profiles.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void refresh()}
          disabled={loading}
          className="btn-press btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-[12px] font-medium"
        >
          <RefreshIcon className="h-3.5 w-3.5" />
          {loading ? "Refreshing..." : "Refresh"}
        </button>
      </header>

      {error && (
        <div
          role="alert"
          className="rounded-lg border border-[#ebc8c7] bg-[#f9e7e7] px-4 py-3 text-[13px] text-[#8c2624]"
        >
          {error}
        </div>
      )}

      {/* Divided Profile Summary Bar */}
      <section className="surface-card animate-enter stagger-1 grid grid-cols-2 divide-y divide-[#e4e1d8] sm:grid-cols-4 sm:divide-x sm:divide-y-0">
        {[
          { label: "Profile", value: profileId },
          { label: "Backend", value: status?.backend || "metal" },
          { label: "Swap Policy", value: status?.swap_policy || "single_active_heavy" },
          { label: "Swaps", value: String(status?.swap_count ?? 0) },
        ].map((stat) => (
          <div key={stat.label} className="px-5 py-4">
            <div className="text-[11px] font-medium text-[#5c5950]">
              {stat.label}
            </div>
            <div className="font-mono-data mt-1 truncate text-[14px] font-semibold tabular-nums text-[#141310]">
              {stat.value}
            </div>
          </div>
        ))}
      </section>

      {/* Pure-SVG VRAM Budget Allocation Bar */}
      <section className="surface-card animate-enter stagger-2 overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#e4e1d8] bg-[#f2f0ea] px-5 py-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <CpuIcon className="h-4 w-4 text-[#5c5950]" />
            <h2 className="text-[13px] font-semibold text-[#141310]">
              Memory Budget Allocation
            </h2>
            <Badge tone={hasLiveResident ? "blue" : "neutral"}>
              {hasLiveResident
                ? "Live resident models"
                : "Installed tier preview"}
            </Badge>
          </div>
          <span className="font-mono-data text-[11.5px] tabular-nums text-[#5c5950]">
            Configured profile ceiling:{" "}
            <strong className="text-[#141310]">{ceilingGb} GB</strong> (
            {profileId})
          </span>
        </div>

        <div className="space-y-4 bg-white p-6">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <div className="font-mono-data text-[13px] tabular-nums text-[#2d2b26]">
              Allocated:{" "}
              <strong className="text-[#141310]">
                {allocation.usedGb.toFixed(2)} GB
              </strong>{" "}
              <span className="text-[#6f6b61]">
                ({((allocation.usedGb / ceilingGb) * 100).toFixed(0)}% of{" "}
                {ceilingGb} GB ceiling)
              </span>
            </div>
            <div className="font-mono-data text-[12.5px] tabular-nums">
              {allocation.overBudget ? (
                <span className="font-semibold text-[#8c2624]">
                  Over ceiling by {(allocation.usedGb - ceilingGb).toFixed(2)} GB
                </span>
              ) : (
                <span className="text-[#23533a]">
                  Headroom: <strong>{allocation.headroomGb.toFixed(2)} GB</strong>
                </span>
              )}
            </div>
          </div>

          <svg
            viewBox={`0 0 ${barWidth} ${barHeight + 22}`}
            className="h-auto w-full select-none"
            role="img"
            aria-label={`Memory budget allocation bar: ${allocation.usedGb.toFixed(2)} GB of ${ceilingGb} GB configured profile ceiling`}
          >
            {/* Background track */}
            <rect
              x={0}
              y={0}
              width={barWidth}
              height={barHeight}
              rx={6}
              fill="#f2f0ea"
              stroke="#e4e1d8"
              strokeWidth={1}
            />

            {/* Stacked segments */}
            {allocation.segments.map((seg) => {
              const x = (seg.startGb / scaleDenom) * barWidth;
              const w = Math.max(4, (seg.sizeGb / scaleDenom) * barWidth);
              const isHovered = hoveredModelId === seg.model.modelId;
              const isDimmed = hoveredModelId !== null && !isHovered;
              return (
                <rect
                  key={seg.model.modelId}
                  x={x}
                  y={1}
                  width={Math.max(2, w - 1)}
                  height={barHeight - 2}
                  rx={3}
                  fill={seg.color}
                  fillOpacity={isDimmed ? 0.35 : isHovered ? 1 : 0.88}
                  stroke={isHovered ? "#141310" : "none"}
                  strokeWidth={isHovered ? 1.5 : 0}
                  onMouseEnter={() => setHoveredModelId(seg.model.modelId)}
                  onMouseLeave={() => setHoveredModelId(null)}
                  className="cursor-pointer transition-opacity duration-150"
                >
                  <title>{`${seg.model.modelId}: ${seg.model.sizeLabel} (${((seg.sizeGb / ceilingGb) * 100).toFixed(1)}% of ${ceilingGb} GB)`}</title>
                </rect>
              );
            })}

            {/* Ceiling tick line if over-budget */}
            {allocation.overBudget && (
              <line
                x1={(ceilingGb / scaleDenom) * barWidth}
                y1={0}
                x2={(ceilingGb / scaleDenom) * barWidth}
                y2={barHeight}
                stroke="#8c2624"
                strokeWidth={2}
                strokeDasharray="3 2"
              />
            )}

            {/* Axis ticks */}
            {[0, 0.25, 0.5, 0.75, 1].map((frac) => {
              const tx = frac * (ceilingGb / scaleDenom) * barWidth;
              const anchor = frac === 0 ? "start" : frac === 1 ? "end" : "middle";
              return (
                <g key={frac}>
                  <line
                    x1={tx}
                    y1={barHeight + 2}
                    x2={tx}
                    y2={barHeight + 6}
                    stroke="#6f6b61"
                    strokeWidth={1}
                  />
                  <text
                    x={tx}
                    y={barHeight + 18}
                    textAnchor={anchor}
                    fontSize="10.5"
                    fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                    fill="#6f6b61"
                  >
                    {`${Math.round(ceilingGb * frac)} GB`}
                  </text>
                </g>
              );
            })}
          </svg>

          {/* Interactive Legend + Hover Detail */}
          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <div className="flex flex-wrap items-center gap-2">
              {allocation.segments.map((seg) => {
                const active = hoveredModelId === seg.model.modelId;
                return (
                  <button
                    key={seg.model.modelId}
                    type="button"
                    onMouseEnter={() => setHoveredModelId(seg.model.modelId)}
                    onMouseLeave={() => setHoveredModelId(null)}
                    className={`inline-flex items-center gap-2 rounded-full border px-2.5 py-1 text-[11.5px] transition-colors ${
                      active
                        ? "border-[#141310] bg-[#f2f0ea] text-[#141310]"
                        : "border-[#e4e1d8] bg-white text-[#2d2b26] hover:border-[#cfcbc0]"
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className="h-2.5 w-2.5 shrink-0 rounded-full"
                      style={{ backgroundColor: seg.color }}
                    />
                    <span className="font-mono-data font-medium">
                      {seg.model.modelId}
                    </span>
                    <span className="font-mono-data tabular-nums text-[#5c5950]">
                      {seg.model.sizeLabel}
                    </span>
                  </button>
                );
              })}
              <span className="inline-flex items-center gap-2 rounded-full border border-[#e4e1d8] bg-[#f8f7f3] px-2.5 py-1 text-[11.5px] text-[#5c5950]">
                <span
                  aria-hidden="true"
                  className="h-2.5 w-2.5 shrink-0 rounded-full border border-[#cfcbc0] bg-[#f2f0ea]"
                />
                <span>Headroom</span>
                <span className="font-mono-data tabular-nums">
                  {allocation.headroomGb.toFixed(2)} GB
                </span>
              </span>
            </div>

            {hoveredSeg && (
              <span className="font-mono-data text-[11.5px] tabular-nums text-[#1b5073]">
                {hoveredSeg.model.modelId}: {hoveredSeg.model.sizeLabel} · ctx{" "}
                {hoveredSeg.model.contextLimit}
              </span>
            )}
          </div>

          {!hasLiveResident && (
            <p className="text-[12px] text-[#6f6b61]">
              No heavy model is currently reported as resident by the backend.
              Showing default installed stack footprint excluding the optional{" "}
              <span className="font-mono-data">gemma4:26b</span> swap-in tier.
            </p>
          )}

          {allocation.extraLoaded.length > 0 && (
            <p className="text-[12px] text-[#5c5950]">
              Additional resident models reported:{" "}
              <span className="font-mono-data text-[#141310]">
                {allocation.extraLoaded.join(", ")}
              </span>
            </p>
          )}
        </div>
      </section>

      {/* Precision Model Residency Matrix */}
      <section className="animate-enter stagger-3 space-y-3">
        <div className="flex items-baseline justify-between gap-2">
          <h2 className="text-[14px] font-semibold text-[#141310]">
            Model Residency Matrix
          </h2>
          <span className="font-mono-data text-[11px] tabular-nums text-[#5c5950]">
            {LOCAL_STACK.length} configured · {loadedSet.size} resident
          </span>
        </div>

        <div className="surface-card overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-[13px]">
              <thead>
                <tr className="border-b border-[#e4e1d8] bg-[#f2f0ea] text-[11.5px] font-semibold text-[#5c5950]">
                  <th className="px-5 py-3">Model / Role</th>
                  <th className="px-4 py-3">Footprint</th>
                  <th className="px-4 py-3">Context</th>
                  <th className="px-4 py-3">Capabilities</th>
                  <th className="px-4 py-3">Purpose</th>
                  <th className="px-5 py-3 text-right">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#e4e1d8] bg-white">
                {LOCAL_STACK.map((model) => {
                  const isLoaded = loadedSet.has(model.modelId);
                  const sizeGb = parseSizeGb(model.sizeLabel);
                  const pct = Math.max(4, (sizeGb / maxModelGb) * 100);
                  const highlighted = hoveredModelId === model.modelId;

                  return (
                    <tr
                      key={model.modelId}
                      onMouseEnter={() => setHoveredModelId(model.modelId)}
                      onMouseLeave={() => setHoveredModelId(null)}
                      className={`transition-colors ${
                        highlighted ? "bg-[#f8f7f3]" : "hover:bg-[#f8f7f3]"
                      }`}
                    >
                      <td className="px-5 py-4 align-top">
                        <div className="font-mono-data whitespace-nowrap text-[13.5px] font-semibold text-[#141310]">
                          {model.modelId}
                        </div>
                        <div className="mt-0.5 text-[11.5px] text-[#5c5950]">
                          {model.role}
                        </div>
                      </td>

                      <td className="px-4 py-4 align-top">
                        <div className="w-28 space-y-1.5">
                          <div className="font-mono-data text-[12px] font-medium tabular-nums text-[#141310]">
                            {model.sizeLabel}
                          </div>
                          <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#ebe8e0]">
                            <div
                              className="h-full rounded-full"
                              style={{
                                width: `${pct}%`,
                                backgroundColor: isLoaded ? "#1b5073" : "#6f6b61",
                              }}
                            />
                          </div>
                        </div>
                      </td>

                      <td className="font-mono-data whitespace-nowrap px-4 py-4 align-top text-[12.5px] tabular-nums text-[#2d2b26]">
                        {model.contextLimit}
                      </td>

                      <td className="px-4 py-4 align-top">
                        <div className="flex flex-wrap gap-1.5">
                          {model.capabilities.map((cap) => (
                            <Badge key={cap} tone="neutral">
                              {cap}
                            </Badge>
                          ))}
                        </div>
                      </td>

                      <td className="max-w-xs px-4 py-4 align-top text-[12.5px] leading-relaxed text-[#5c5950]">
                        {model.purpose}
                      </td>

                      <td className="whitespace-nowrap px-5 py-4 text-right align-top">
                        <Badge tone={isLoaded ? "blue" : "green"}>
                          {isLoaded ? "Resident" : "Installed"}
                        </Badge>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      </section>
    </div>
  );
}
