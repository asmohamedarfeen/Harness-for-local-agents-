import { useCallback, useEffect, useState } from "react";
import { Badge } from "../components/Badge";
import { RefreshIcon } from "../components/Icons";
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

export function ModelsPage() {
  const [status, setStatus] = useState<ModelsStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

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

  const loadedSet = new Set(status?.loaded_heavy_models ?? []);

  return (
    <div className="space-y-10">
      <header className="animate-enter flex flex-wrap items-end justify-between gap-4">
        <div className="space-y-2">
          <h1 className="font-editorial text-[34px] text-[#111111]">
            Models &amp; Hardware
          </h1>
          <p className="text-[14px] text-[#787774]">
            Local Ollama registry and VRAM-aware residency policy.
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
          className="rounded-lg border border-[#f4d4d4] bg-[#fdebeb] px-4 py-3 text-[13px] text-[#9f2f2d]"
        >
          {error}
        </div>
      )}

      {/* Active Profile Summary */}
      <section className="surface-card animate-enter stagger-1 grid grid-cols-2 divide-y divide-[#eaeaea] sm:grid-cols-4 sm:divide-x sm:divide-y-0">
        {[
          { label: "Profile", value: status?.profile_id || "metal-24gb" },
          { label: "Backend", value: status?.backend || "metal" },
          { label: "Swap Policy", value: status?.swap_policy || "single_active_heavy" },
          { label: "Swaps", value: String(status?.swap_count ?? 0) },
        ].map((stat) => (
          <div key={stat.label} className="p-5">
            <div className="text-[11px] uppercase tracking-[0.06em] text-[#9b9a97]">
              {stat.label}
            </div>
            <div className="font-mono-data mt-1.5 truncate text-[14px] font-medium text-[#111111]">
              {stat.value}
            </div>
          </div>
        ))}
      </section>

      {/* Model Bento Grid */}
      <section className="animate-enter stagger-2 space-y-4">
        <h2 className="text-[13px] font-semibold uppercase tracking-[0.06em] text-[#787774]">
          Configured Stack
        </h2>
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          {LOCAL_STACK.map((model) => {
            const isLoaded = loadedSet.has(model.modelId);
            return (
              <article
                key={model.modelId}
                className="surface-card flex flex-col justify-between p-6"
              >
                <div className="space-y-3">
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <div className="font-mono-data text-[15px] font-semibold text-[#111111]">
                        {model.modelId}
                      </div>
                      <div className="mt-0.5 text-[11px] uppercase tracking-[0.06em] text-[#9b9a97]">
                        {model.role}
                      </div>
                    </div>
                    <Badge tone={isLoaded ? "blue" : "green"}>
                      {isLoaded ? "Resident" : "Installed"}
                    </Badge>
                  </div>

                  <p className="text-[13px] leading-relaxed text-[#55544f]">
                    {model.purpose}
                  </p>
                </div>

                <div className="mt-5 flex flex-wrap items-center justify-between gap-2 border-t border-[#eaeaea] pt-4">
                  <div className="flex flex-wrap gap-1.5">
                    {model.capabilities.map((cap) => (
                      <Badge key={cap} tone="neutral">
                        {cap}
                      </Badge>
                    ))}
                  </div>
                  <div className="font-mono-data text-[11px] text-[#787774]">
                    {model.sizeLabel} · ctx {model.contextLimit}
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      </section>
    </div>
  );
}
