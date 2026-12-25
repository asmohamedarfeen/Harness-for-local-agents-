import { useRef, useState, type DragEvent } from "react";
import { Badge } from "../components/Badge";
import { MarkdownRenderer } from "../components/MarkdownRenderer";
import { runWorker } from "../services/api";
import type { Session } from "../types/api";

interface OcrPageProps {
  session: Session;
  onAskWorkbench: (prompt: string) => void;
}

const OCR_TASKS = [
  { id: "Text Recognition:", label: "Text Recognition" },
  { id: "Table Recognition:", label: "Table Recognition" },
  { id: "Formula Recognition:", label: "Formula Recognition" },
];

export function OcrPage({ session, onAskWorkbench }: OcrPageProps) {
  const isReviewer = session.role === "reviewer";
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [tab, setTab] = useState<"extract" | "tiler">("extract");
  const [task, setTask] = useState(OCR_TASKS[0].id);
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [fileName, setFileName] = useState("");
  const [extracted, setExtracted] = useState("");
  const [tags, setTags] = useState<string[]>([]);
  const [indexed, setIndexed] = useState(false);
  const [error, setError] = useState("");

  // P&ID Tiler & Router state
  const [imgWidth, setImgWidth] = useState("4096");
  const [imgHeight, setImgHeight] = useState("2896");
  const [tileSize, setTileSize] = useState("1024");
  const [overlap, setOverlap] = useState("0.15");
  const [tilePlan, setTilePlan] = useState<{
    count?: number;
    tiles?: Array<{ tile_id?: string; x?: number; y?: number; width?: number; height?: number }>;
  } | null>(null);
  const [routeConf, setRouteConf] = useState("0.72");
  const [routeSelectable, setRouteSelectable] = useState(true);
  const [routeTable, setRouteTable] = useState(false);
  const [routeDecision, setRouteDecision] = useState<{
    engine?: string;
    escalate_vlm?: boolean;
  } | null>(null);

  async function processFile(file: File) {
    if (isReviewer || busy) return;
    setError("");
    setIndexed(false);
    setFileName(file.name);
    setBusy(true);
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(new Error("Could not read image file."));
        reader.onload = () => resolve(String(reader.result || ""));
        reader.readAsDataURL(file);
      });
      const base64 = dataUrl.includes(",") ? dataUrl.split(",")[1] : dataUrl;

      const res = await runWorker(session.token, {
        worker: "ocr",
        action: "extract_document",
        args: { image_b64: base64, task, model_id: "glm-ocr:q8_0" },
      });
      const payload = (res.result ?? {}) as { text?: string; tags?: string[] };
      setExtracted(String(payload.text || ""));
      setTags(Array.isArray(payload.tags) ? payload.tags : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "OCR extraction failed.");
    } finally {
      setBusy(false);
    }
  }

  function handleDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setDragging(false);
    const f = e.dataTransfer?.files?.[0];
    if (f) void processFile(f);
  }

  async function handleIndexIntoRag() {
    if (!extracted.trim() || isReviewer) return;
    setError("");
    try {
      await runWorker(session.token, {
        worker: "rag",
        action: "index_doc",
        args: {
          document_id: `ocr-${fileName || Date.now()}.md`,
          filename: `${fileName || "scan"} (OCR).md`,
          text: extracted,
          embed: true,
        },
      });
      setIndexed(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to index OCR output.");
    }
  }

  async function handlePlanTiles() {
    if (isReviewer || busy) return;
    setError("");
    setBusy(true);
    try {
      const parsedOverlap = Number(overlap);
      const res = await runWorker(session.token, {
        worker: "ocr",
        action: "plan_pid_tiles",
        args: {
          image_width: Number(imgWidth) || 4096,
          image_height: Number(imgHeight) || 2896,
          tile_size: Number(tileSize) || 1024,
          overlap_ratio:
            overlap.trim() !== "" && Number.isFinite(parsedOverlap)
              ? parsedOverlap
              : 0.15,
        },
      });
      setTilePlan((res.result ?? res) as typeof tilePlan);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Tile planning failed.");
    } finally {
      setBusy(false);
    }
  }

  async function handleRoutePage() {
    if (isReviewer || busy) return;
    setError("");
    setBusy(true);
    try {
      const parsedConf = Number(routeConf);
      const res = await runWorker(session.token, {
        worker: "ocr",
        action: "route_page",
        args: {
          has_selectable_text: routeSelectable,
          avg_confidence:
            routeConf.trim() !== "" && Number.isFinite(parsedConf)
              ? parsedConf
              : 0.72,
          has_complex_table: routeTable,
          threshold: 0.8,
        },
      });
      setRouteDecision((res.result ?? res) as typeof routeDecision);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Page routing failed.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-10">
      <header className="animate-enter flex flex-wrap items-end justify-between gap-4">
        <div className="space-y-2">
          <h1 className="font-editorial text-[34px] text-[#111111]">
            OCR &amp; P&amp;ID Studio
          </h1>
          <p className="text-[14px] text-[#787774]">
            Extract structured Markdown, tables, LaTeX formulas, and equipment
            tags locally using <span className="font-mono-data">glm-ocr:q8_0</span>.
          </p>
        </div>

        <div className="inline-flex rounded-md border border-[#eaeaea] bg-white p-0.5">
          <button
            type="button"
            onClick={() => setTab("extract")}
            className={`btn-press rounded px-3 py-1.5 text-[12px] font-medium ${
              tab === "extract"
                ? "bg-[#111111] text-white"
                : "text-[#787774] hover:text-[#111111]"
            }`}
          >
            Extract Document
          </button>
          <button
            type="button"
            onClick={() => setTab("tiler")}
            className={`btn-press rounded px-3 py-1.5 text-[12px] font-medium ${
              tab === "tiler"
                ? "bg-[#111111] text-white"
                : "text-[#787774] hover:text-[#111111]"
            }`}
          >
            P&amp;ID Tiler &amp; Router
          </button>
        </div>
      </header>

      {error && (
        <div
          role="alert"
          className="rounded-lg border border-[#f4d4d4] bg-[#fdebeb] px-4 py-3 text-[13px] text-[#9f2f2d]"
        >
          {error}
        </div>
      )}

      {tab === "tiler" && (
        <section className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <div className="surface-card space-y-4 p-6">
            <h2 className="text-[13px] font-semibold uppercase tracking-[0.06em] text-[#787774]">
              Overlapping P&amp;ID Tile Planner
            </h2>
            <div className="grid grid-cols-2 gap-3">
              <label className="space-y-1 text-[12px] text-[#787774]">
                <span>Width (px)</span>
                <input
                  value={imgWidth}
                  onChange={(e) => setImgWidth(e.target.value)}
                  className="font-mono-data w-full rounded-md border border-[#eaeaea] bg-[#fbfbfa] px-3 py-1.5 text-[13px] text-[#111111]"
                />
              </label>
              <label className="space-y-1 text-[12px] text-[#787774]">
                <span>Height (px)</span>
                <input
                  value={imgHeight}
                  onChange={(e) => setImgHeight(e.target.value)}
                  className="font-mono-data w-full rounded-md border border-[#eaeaea] bg-[#fbfbfa] px-3 py-1.5 text-[13px] text-[#111111]"
                />
              </label>
              <label className="space-y-1 text-[12px] text-[#787774]">
                <span>Tile size (px)</span>
                <input
                  value={tileSize}
                  onChange={(e) => setTileSize(e.target.value)}
                  className="font-mono-data w-full rounded-md border border-[#eaeaea] bg-[#fbfbfa] px-3 py-1.5 text-[13px] text-[#111111]"
                />
              </label>
              <label className="space-y-1 text-[12px] text-[#787774]">
                <span>Overlap ratio</span>
                <input
                  value={overlap}
                  onChange={(e) => setOverlap(e.target.value)}
                  className="font-mono-data w-full rounded-md border border-[#eaeaea] bg-[#fbfbfa] px-3 py-1.5 text-[13px] text-[#111111]"
                />
              </label>
            </div>
            <button
              type="button"
              disabled={isReviewer || busy}
              onClick={() => void handlePlanTiles()}
              className="btn-press btn-primary px-4 py-2 text-[12px] font-medium"
            >
              Compute Tile Grid
            </button>
            {tilePlan && (
              <div className="space-y-2 rounded-md bg-[#f4f3ef] p-4">
                <Badge tone="green">
                  {tilePlan.count ?? 0} overlapping{" "}
                  {(tilePlan.count ?? 0) === 1 ? "tile" : "tiles"}
                </Badge>
                <div className="font-mono-data max-h-40 overflow-y-auto text-[11px] text-[#2f3437]">
                  {(tilePlan.tiles ?? []).slice(0, 16).map((t, i) => (
                    <div key={i}>
                      {t.tile_id || `tile-${i}`}: ({t.x}, {t.y}) · {t.width}×{t.height}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          <div className="surface-card space-y-4 p-6">
            <h2 className="text-[13px] font-semibold uppercase tracking-[0.06em] text-[#787774]">
              Page Engine Router (Digital / OCR / VLM)
            </h2>
            <label className="block space-y-1 text-[12px] text-[#787774]">
              <span>Average OCR confidence (0.0 – 1.0)</span>
              <input
                value={routeConf}
                onChange={(e) => setRouteConf(e.target.value)}
                className="font-mono-data w-full rounded-md border border-[#eaeaea] bg-[#fbfbfa] px-3 py-1.5 text-[13px] text-[#111111]"
              />
            </label>
            <div className="flex flex-wrap gap-4 text-[13px] text-[#2f3437]">
              <label className="inline-flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={routeSelectable}
                  onChange={(e) => setRouteSelectable(e.target.checked)}
                />
                Has selectable text
              </label>
              <label className="inline-flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={routeTable}
                  onChange={(e) => setRouteTable(e.target.checked)}
                />
                Complex table / drawing
              </label>
            </div>
            <button
              type="button"
              disabled={isReviewer || busy}
              onClick={() => void handleRoutePage()}
              className="btn-press btn-primary px-4 py-2 text-[12px] font-medium"
            >
              Evaluate Route
            </button>
            {routeDecision && (
              <div className="flex flex-wrap items-center gap-2 rounded-md bg-[#f4f3ef] p-4">
                <Badge tone={routeDecision.escalate_vlm ? "blue" : "green"}>
                  Engine: {routeDecision.engine || "ocr"}
                </Badge>
                <span className="text-[12px] text-[#55544f]">
                  {routeDecision.escalate_vlm
                    ? "Escalates to Vision model (qwen3.5:9b / gemma4:26b)"
                    : "Handled locally without heavy VLM escalation"}
                </span>
              </div>
            )}
          </div>
        </section>
      )}

      {tab === "extract" && (
        <>

      {/* Mode pills */}
      <div className="flex flex-wrap gap-2">
        {OCR_TASKS.map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => setTask(t.id)}
            className={`btn-press rounded-md border px-3 py-1.5 text-[12px] font-medium ${
              task === t.id
                ? "border-[#111111] bg-[#111111] text-white"
                : "border-[#eaeaea] bg-white text-[#55544f] hover:border-[#d8d7d2]"
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {/* Dropzone */}
      <div
        onDragOver={(e) => {
          e.preventDefault();
          if (!isReviewer) setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={handleDrop}
        className={`surface-card flex flex-col items-center justify-center gap-3 border-dashed p-10 text-center ${
          dragging ? "border-[#1f6c9f] bg-[#e1f3fe]/25" : "border-[#d8d7d2]"
        }`}
      >
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*,.heic,.heif"
          aria-label="Upload image for OCR"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) {
              void processFile(f);
              e.target.value = "";
            }
          }}
        />
        <div className="text-[14px] font-medium text-[#111111]">
          {busy
            ? `Running glm-ocr:q8_0 on ${fileName}...`
            : "Drop a scan, screenshot, table, or P&ID drawing"}
        </div>
        <p className="text-[12px] text-[#787774]">
          Supports PNG, JPG, WebP, and HEIC/HEIF (auto-converted locally)
        </p>
        <button
          type="button"
          disabled={isReviewer || busy}
          onClick={() => fileInputRef.current?.click()}
          className="btn-press btn-primary mt-1 px-4 py-2 text-[12px] font-medium"
        >
          {busy ? "Extracting..." : "Choose image"}
        </button>
      </div>

      {/* Extracted output */}
      {extracted && (
        <section className="surface-card overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#eaeaea] bg-[#fbfbfa] px-5 py-3">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone="green">glm-ocr:q8_0</Badge>
              {tags.map((tag) => (
                <Badge key={tag} tone="blue">
                  {tag}
                </Badge>
              ))}
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={indexed}
                onClick={() => void handleIndexIntoRag()}
                className="btn-press btn-secondary px-3 py-1 text-[11px] font-medium"
              >
                {indexed ? "Indexed in RAG" : "Index into RAG"}
              </button>
              <button
                type="button"
                onClick={() =>
                  onAskWorkbench(
                    `Review this OCR extraction from "${fileName}":\n\n${extracted}\n\nSummarize findings and draft key action items.`,
                  )
                }
                className="btn-press btn-primary px-3 py-1 text-[11px] font-medium"
              >
                Send to Workbench
              </button>
            </div>
          </div>
          <div className="p-6">
            <MarkdownRenderer content={extracted} />
          </div>
        </section>
      )}
        </>
      )}
    </div>
  );
}
