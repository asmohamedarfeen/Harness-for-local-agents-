import { useCallback, useEffect, useMemo, useState } from "react";
import { Badge } from "../components/Badge";
import { RefreshIcon } from "../components/Icons";
import { getInstalledModels, getModels, type InstalledModelsResponse } from "../services/api";
import type { LocalModelSpec, ModelsStatus } from "../types/api";

const LOCAL_STACK: LocalModelSpec[] = [
  { role: "planner · coder · vision", modelId: "qwen3.5:9b", sizeLabel: "7.6 GB", contextLimit: "24,576", capabilities: ["Vision", "Tools", "GBNF"], isHeavy: true, purpose: "" },
  { role: "fast · router", modelId: "qwen3.5:4b", sizeLabel: "4.0 GB", contextLimit: "16,384", capabilities: ["Vision", "Tools"], isHeavy: false, purpose: "" },
  { role: "ocr", modelId: "glm-ocr:q8_0", sizeLabel: "1.8 GB", contextLimit: "16,384", capabilities: ["OCR", "Tables", "LaTeX"], isHeavy: false, purpose: "" },
  { role: "embedder", modelId: "nomic-embed-text", sizeLabel: "274 MB", contextLimit: "8,192", capabilities: ["768-dim", "RAG"], isHeavy: false, purpose: "" },
  { role: "heavy (optional)", modelId: "gemma4:26b", sizeLabel: "16.0 GB", contextLimit: "24,576", capabilities: ["MoE", "Vision", "Tools"], isHeavy: true, purpose: "" },
];

const MODEL_COLORS: Record<string, string> = {
  "qwen3.5:9b": "#1d4ed8",
  "qwen3.5:4b": "#166534",
  "glm-ocr:q8_0": "#b45309",
  "nomic-embed-text": "#52525b",
  "gemma4:26b": "#991b1b",
};

const MAX_CONTEXT = 24576;

function parseSizeGb(label: string): number {
  const m = /^([\d.]+)\s*(GB|MB)$/i.exec(label.trim());
  if (!m) return 0;
  const val = Number(m[1]);
  return Number.isFinite(val) ? (m[2].toUpperCase() === "MB" ? val / 1024 : val) : 0;
}

function parseContext(label: string): number {
  const num = Number(label.replace(/,/g, ""));
  return Number.isFinite(num) ? num : 0;
}

function deriveCeilingGb(profileId: string): number {
  const m = /(\d+)\s*gb/i.exec(profileId);
  return m && Number(m[1]) > 0 ? Number(m[1]) : 24;
}

function normalizeModelKey(name: string): string {
  const n = name.trim().toLowerCase();
  return n.endsWith(":latest") ? n.slice(0, -":latest".length) : n;
}

function formatBytes(bytes?: number): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return "—";
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1) return `${gb.toFixed(1)} GB`;
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

export function ModelsPage() {
  const [status, setStatus] = useState<ModelsStatus | null>(null);
  const [discovery, setDiscovery] = useState<InstalledModelsResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [hoverId, setHoverId] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setError("");
    setLoading(true);
    try {
      const [s, d] = await Promise.all([
        getModels(),
        getInstalledModels().catch(() => null),
      ]);
      setStatus(s);
      setDiscovery(d);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load models.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);

  const profileId = status?.profile_id || "metal-24gb";
  const ceilingGb = useMemo(() => deriveCeilingGb(profileId), [profileId]);
  const installedMap = useMemo(() => {
    const map = new Map<string, { name: string; size?: number; family?: string; params?: string; quant?: string }>();
    for (const m of discovery?.installed ?? []) {
      map.set(normalizeModelKey(m.name), {
        name: m.name,
        size: m.size,
        family: m.details?.family,
        params: m.details?.parameter_size,
        quant: m.details?.quantization_level,
      });
    }
    return map;
  }, [discovery]);
  const profileKeys = useMemo(() => new Set(LOCAL_STACK.map((m) => normalizeModelKey(m.modelId))), []);
  const extraModels = useMemo(
    () => (discovery?.installed ?? []).filter((m) => !profileKeys.has(normalizeModelKey(m.name))),
    [discovery, profileKeys],
  );
  const loadedSet = useMemo(() => {
    const set = new Set((status?.loaded_heavy_models ?? []).map(normalizeModelKey));
    for (const m of discovery?.running ?? []) {
      set.add(normalizeModelKey(m.name));
    }
    return set;
  }, [status, discovery]);
  const hasLive = loadedSet.size > 0;

  const alloc = useMemo(() => {
    const src = hasLive
      ? LOCAL_STACK.filter((m) => loadedSet.has(normalizeModelKey(m.modelId)))
      : LOCAL_STACK.filter((m) => m.modelId !== "gemma4:26b");
    let used = 0;
    const segments = src.map((m) => {
      const gb = parseSizeGb(m.sizeLabel);
      used += gb;
      return { model: m, gb, color: MODEL_COLORS[m.modelId] ?? "#52525b" };
    });
    const denom = Math.max(ceilingGb, used, 1);
    const pctUsed = Math.min(100, (used / ceilingGb) * 100);
    return { segments, used, denom, headroom: Math.max(0, ceilingGb - used), over: used > ceilingGb, pctUsed };
  }, [hasLive, loadedSet, ceilingGb]);

  const ticks = useMemo(() => [0, 0.25, 0.5, 0.75, 1].map((r) => ({ pct: r * 100, gb: Math.round(ceilingGb * r * 10) / 10 })), [ceilingGb]);

  return (
    <div className="animate-enter space-y-4">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-[20px] font-semibold tracking-[-0.025em] text-[#09090b]">Models</h1>
        <div className="flex items-center gap-2">
          <span className="font-mono-data inline-flex items-center gap-1.5 rounded-md border border-[#bbf7d0] bg-[#f0fdf4] px-2 py-1 text-[11px] font-medium text-[#166534]">
            <span className="h-1.5 w-1.5 rounded-full bg-[#166534]" />
            {profileId}
          </span>
          <button
            type="button"
            onClick={() => void refresh()}
            disabled={loading}
            className="btn-press btn-secondary inline-flex items-center gap-1.5 px-2.5 py-1 text-[12px] font-medium"
          >
            <RefreshIcon className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            Refresh
          </button>
        </div>
      </header>

      {error && (
        <div role="alert" className="rounded-md border border-[#fecaca] bg-[#fef2f2] px-3 py-2 text-[12px] text-[#991b1b]">
          {error}
        </div>
      )}

      {/* Crisp 4-cell Telemetry Bar */}
      <section className="surface-card grid grid-cols-2 divide-y divide-[#e4e4e7] sm:grid-cols-4 sm:divide-x sm:divide-y-0">
        {[
          { label: "Profile", value: profileId, dot: "bg-[#166534]" },
          { label: "Backend", value: status?.backend || "metal", dot: "bg-[#1d4ed8]" },
          { label: "Swap Policy", value: status?.swap_policy || "single_active_heavy", dot: "" },
          { label: "Swaps", value: String(status?.swap_count ?? 0), dot: "" },
        ].map((item) => (
          <div key={item.label} className="px-4 py-3">
            <div className="text-[10.5px] font-semibold uppercase tracking-wide text-[#71717a]">{item.label}</div>
            <div className="font-mono-data mt-1 flex items-center gap-1.5 truncate text-[13px] font-semibold text-[#09090b]">
              {item.dot && <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${item.dot}`} />}
              <span className="truncate">{item.value}</span>
            </div>
          </div>
        ))}
      </section>

      {/* Precision VRAM / Memory Allocation Gauge */}
      <section className="surface-elevated space-y-3 px-4 py-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="text-[12.5px] font-semibold text-[#09090b]">VRAM Allocation</span>
            <Badge tone={hasLive ? "blue" : "neutral"} dot>
              {hasLive ? "Resident" : "Stack Preview"}
            </Badge>
          </div>
          <div className="font-mono-data flex items-center gap-2 text-[11.5px]">
            <span
              className={
                alloc.over && (status?.swap_policy || "single_active_heavy") !== "single_active_heavy"
                  ? "font-semibold text-[#991b1b]"
                  : "font-semibold text-[#09090b]"
              }
            >
              {alloc.used.toFixed(1)} GB
            </span>
            <span className="text-[#71717a]">/ {ceilingGb} GB ({alloc.pctUsed.toFixed(0)}%)</span>
            <span className="text-[#d4d4d8]">·</span>
            {alloc.over && (status?.swap_policy || "single_active_heavy") === "single_active_heavy" && !hasLive ? (
              <span className="font-medium text-[#71717a]">
                swapped · single active heavy
              </span>
            ) : (
              <span className={alloc.over ? "font-semibold text-[#991b1b]" : "text-[#166534]"}>
                {alloc.over ? `+${(alloc.used - ceilingGb).toFixed(1)} GB over` : `${alloc.headroom.toFixed(1)} GB free`}
              </span>
            )}
          </div>
        </div>

        {/* Stacked proportional bar */}
        <div className="space-y-1">
          <div className="flex h-5 w-full overflow-hidden rounded-md border border-[#e4e4e7] bg-[#f4f4f5]">
            {alloc.segments.map((seg) => {
              const pct = (seg.gb / alloc.denom) * 100;
              const dimmed = hoverId !== null && hoverId !== seg.model.modelId;
              const highlighted = hoverId === seg.model.modelId;
              return (
                <div
                  key={seg.model.modelId}
                  onMouseEnter={() => setHoverId(seg.model.modelId)}
                  onMouseLeave={() => setHoverId(null)}
                  title={`${seg.model.modelId}: ${seg.model.sizeLabel}`}
                  style={{
                    width: `${pct}%`,
                    backgroundColor: seg.color,
                    opacity: dimmed ? 0.25 : 1,
                  }}
                  className={`relative flex h-full items-center justify-center overflow-hidden border-r border-white/80 transition-opacity duration-150 last:border-r-0 ${
                    highlighted ? "ring-1 ring-[#09090b] ring-inset" : ""
                  }`}
                >
                  {pct >= 12 && (
                    <span className="font-mono-data truncate px-1 text-[10px] font-semibold text-white">
                      {seg.gb >= 1 ? `${seg.gb.toFixed(1)}G` : `${Math.round(seg.gb * 1024)}M`}
                    </span>
                  )}
                </div>
              );
            })}
          </div>

          {/* Honest scale ticks */}
          <div className="font-mono-data relative h-4 text-[10px] text-[#71717a]">
            {ticks.map((t, i) => (
              <span
                key={t.gb}
                style={{ left: `${t.pct}%` }}
                className={`absolute top-0.5 whitespace-nowrap ${i === 0 ? "" : i === ticks.length - 1 ? "-translate-x-full" : "-translate-x-1/2"}`}
              >
                {t.gb} GB
              </span>
            ))}
          </div>
        </div>

        {/* Hover-synced legend */}
        <div className="flex flex-wrap items-center gap-2 pt-0.5">
          {alloc.segments.map((seg) => {
            const dimmed = hoverId !== null && hoverId !== seg.model.modelId;
            return (
              <button
                key={seg.model.modelId}
                type="button"
                onMouseEnter={() => setHoverId(seg.model.modelId)}
                onMouseLeave={() => setHoverId(null)}
                className={`btn-press inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11px] transition-opacity ${
                  hoverId === seg.model.modelId
                    ? "border-[#09090b] bg-[#f4f4f5]"
                    : "border-[#e4e4e7] bg-[#fafafa]"
                } ${dimmed ? "opacity-40" : "opacity-100"}`}
              >
                <span className="h-2 w-2 rounded-xs" style={{ backgroundColor: seg.color }} />
                <span className="font-mono-data font-medium text-[#09090b]">{seg.model.modelId}</span>
                <span className="font-mono-data text-[#71717a]">{seg.model.sizeLabel}</span>
              </button>
            );
          })}
        </div>
      </section>

      {/* Sharp Model Registry Table */}
      <section className="surface-card overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-[12.5px]">
            <thead>
              <tr className="border-b border-[#e4e4e7] bg-[#fafafa] text-[10.5px] font-semibold uppercase tracking-wide text-[#71717a]">
                <th className="px-3.5 py-2">Model</th>
                <th className="px-3.5 py-2">Role</th>
                <th className="px-3.5 py-2">Footprint</th>
                <th className="px-3.5 py-2">Context</th>
                <th className="px-3.5 py-2">Capabilities</th>
                <th className="px-3.5 py-2 text-right">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#e4e4e7]">
              {LOCAL_STACK.map((m) => {
                const isLoaded = loadedSet.has(normalizeModelKey(m.modelId));
                const gb = parseSizeGb(m.sizeLabel);
                const memPct = Math.min(100, Math.max(3, (gb / ceilingGb) * 100));
                const ctx = parseContext(m.contextLimit);
                const ctxPct = Math.min(100, Math.max(8, (ctx / MAX_CONTEXT) * 100));
                const color = MODEL_COLORS[m.modelId] ?? "#52525b";
                const isHovered = hoverId === m.modelId;
                return (
                  <tr
                    key={m.modelId}
                    onMouseEnter={() => setHoverId(m.modelId)}
                    onMouseLeave={() => setHoverId(null)}
                    className={`transition-colors ${isHovered ? "bg-[#f4f4f5]" : "hover:bg-[#fafafa]"}`}
                  >
                    <td className="font-mono-data whitespace-nowrap px-3.5 py-2.5">
                      <div className="flex items-center gap-2">
                        <span className="h-2.5 w-2.5 shrink-0 rounded-xs" style={{ backgroundColor: color }} />
                        <span className="font-semibold text-[#09090b]">{m.modelId}</span>
                      </div>
                    </td>
                    <td className="whitespace-nowrap px-3.5 py-2.5 text-[#52525b]">{m.role}</td>
                    <td className="whitespace-nowrap px-3.5 py-2.5">
                      <div className="flex items-center gap-2">
                        <span className="font-mono-data w-14 text-[11.5px] text-[#09090b]">{m.sizeLabel}</span>
                        <div className="hidden h-1.5 w-16 overflow-hidden rounded-full bg-[#e4e4e7] sm:block">
                          <div className="h-full rounded-full" style={{ width: `${memPct}%`, backgroundColor: color }} />
                        </div>
                      </div>
                    </td>
                    <td className="whitespace-nowrap px-3.5 py-2.5">
                      <div className="flex items-center gap-2">
                        <span className="font-mono-data w-12 text-[11.5px] text-[#52525b]">{m.contextLimit}</span>
                        <div className="hidden h-1.5 w-12 overflow-hidden rounded-full bg-[#e4e4e7] sm:block">
                          <div className="h-full rounded-full bg-[#3f3f46]" style={{ width: `${ctxPct}%` }} />
                        </div>
                      </div>
                    </td>
                    <td className="px-3.5 py-2.5">
                      <div className="flex flex-wrap gap-1">
                        {m.capabilities.map((c) => (
                          <span key={c} className="font-mono-data rounded border border-[#e4e4e7] bg-[#fafafa] px-1.5 py-0.5 text-[10.5px] text-[#52525b]">
                            {c}
                          </span>
                        ))}
                      </div>
                    </td>
                    <td className="whitespace-nowrap px-3.5 py-2.5 text-right">
                      {isLoaded ? (
                        <span className="inline-flex items-center gap-1.5 rounded-md border border-[#bfdbfe] bg-[#eff6ff] px-2 py-0.5 text-[11px] font-medium text-[#1d4ed8]">
                          <span className="animate-soft-pulse h-1.5 w-1.5 rounded-full bg-[#1d4ed8]" />
                          Resident
                        </span>
                      ) : !discovery?.ollama_reachable ? (
                        <Badge tone="neutral">Offline</Badge>
                      ) : installedMap.has(normalizeModelKey(m.modelId)) ? (
                        <Badge tone="green" dot>Installed</Badge>
                      ) : (
                        <span className="inline-flex items-center rounded-md border border-[#fde68a] bg-[#fffbeb] px-2 py-0.5 text-[11px] font-medium text-[#92400e]">
                          Missing
                        </span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      {extraModels.length > 0 && (
        <section className="surface-card overflow-hidden">
          <div className="flex items-center justify-between border-b border-[#e4e4e7] px-4 py-2.5">
            <h2 className="text-[12.5px] font-semibold text-[#09090b]">
              Extra Models Installed on This Computer ({extraModels.length})
            </h2>
            <span className="text-[11px] text-[#71717a]">Detected via local Ollama /api/tags</span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-[12px]">
              <thead className="bg-[#fafafa] text-[10.5px] uppercase tracking-wide text-[#71717a]">
                <tr>
                  <th className="px-3.5 py-2 font-semibold">Model</th>
                  <th className="px-3.5 py-2 font-semibold">Size</th>
                  <th className="px-3.5 py-2 font-semibold">Params</th>
                  <th className="px-3.5 py-2 font-semibold">Quant</th>
                  <th className="px-3.5 py-2 font-semibold text-right">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#e4e4e7]">
                {extraModels.map((em) => {
                  const isRunning = loadedSet.has(normalizeModelKey(em.name));
                  return (
                    <tr key={em.name} className="hover:bg-[#fafafa]">
                      <td className="font-mono-data px-3.5 py-2 font-semibold text-[#09090b]">{em.name}</td>
                      <td className="font-mono-data px-3.5 py-2 text-[#52525b]">{formatBytes(em.size)}</td>
                      <td className="font-mono-data px-3.5 py-2 text-[#52525b]">{em.details?.parameter_size || "—"}</td>
                      <td className="font-mono-data px-3.5 py-2 text-[#52525b]">{em.details?.quantization_level || "—"}</td>
                      <td className="px-3.5 py-2 text-right">
                        {isRunning ? <Badge tone="blue" dot>Resident</Badge> : <Badge tone="neutral">Unassigned</Badge>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
