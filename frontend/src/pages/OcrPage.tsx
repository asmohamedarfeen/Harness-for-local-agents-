import { useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import { Badge } from "../components/Badge";
import {
  CheckIcon,
  CloseIcon,
  CopyIcon,
  ImageIcon,
  ScanIcon,
  TableIcon,
  UploadIcon,
} from "../components/Icons";
import { MarkdownRenderer } from "../components/MarkdownRenderer";
import { runWorker } from "../services/api";
import type { Session } from "../types/api";

interface OcrPageProps {
  session: Session;
  onAskWorkbench: (prompt: string) => void;
}

interface TileRect {
  tile_id: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

const OCR_TASKS = [
  {
    id: "Text Recognition:",
    label: "Text Recognition",
    hint: "Reports, SOPs, inspection sheets, handwritten notes",
  },
  {
    id: "Table Recognition:",
    label: "Table Recognition",
    hint: "Dense grids, BOM schedules, thickness logs",
  },
  {
    id: "Formula Recognition:",
    label: "Formula Recognition",
    hint: "Equations, ASME calculations, LaTeX expressions",
  },
];

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function computePreviewTiles(
  width: number,
  height: number,
  tileSize: number,
  overlapRatio: number,
): TileRect[] {
  const safeW = Math.max(256, Math.min(32000, Math.round(width) || 4096));
  const safeH = Math.max(256, Math.min(32000, Math.round(height) || 2896));
  const safeTile = Math.max(128, Math.min(Math.max(safeW, safeH), Math.round(tileSize) || 1024));
  const safeOverlap = Math.max(0, Math.min(0.6, Number.isFinite(overlapRatio) ? overlapRatio : 0.15));
  const stride = Math.max(64, Math.round(safeTile * (1 - safeOverlap)));

  const xs: number[] = [];
  for (let x = 0; x < safeW; x += stride) {
    xs.push(x);
    if (x + safeTile >= safeW) break;
  }
  const ys: number[] = [];
  for (let y = 0; y < safeH; y += stride) {
    ys.push(y);
    if (y + safeTile >= safeH) break;
  }

  const tiles: TileRect[] = [];
  let rowIdx = 0;
  for (const y of ys) {
    let colIdx = 0;
    for (const x of xs) {
      const tw = Math.min(safeTile, safeW - x);
      const th = Math.min(safeTile, safeH - y);
      tiles.push({
        tile_id: `r${rowIdx}-c${colIdx}`,
        x,
        y,
        width: tw,
        height: th,
      });
      colIdx++;
      if (tiles.length >= 120) return tiles;
    }
    rowIdx++;
  }
  return tiles;
}

function computeTileOverlapPct(tile: TileRect, all: TileRect[]): number {
  let maxOverlapRatio = 0;
  const area = tile.width * tile.height;
  if (area <= 0) return 0;
  for (const other of all) {
    if (other.tile_id === tile.tile_id) continue;
    const ix = Math.max(0, Math.min(tile.x + tile.width, other.x + other.width) - Math.max(tile.x, other.x));
    const iy = Math.max(0, Math.min(tile.y + tile.height, other.y + other.height) - Math.max(tile.y, other.y));
    const inter = ix * iy;
    if (inter > 0) {
      const ratio = inter / area;
      if (ratio > maxOverlapRatio) maxOverlapRatio = ratio;
    }
  }
  return maxOverlapRatio * 100;
}

export function OcrPage({ session, onAskWorkbench }: OcrPageProps) {
  const isReviewer = session.role === "reviewer";
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [tab, setTab] = useState<"extract" | "tiler">("extract");
  const [task, setTask] = useState(OCR_TASKS[0].id);
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [fileName, setFileName] = useState("");
  const [fileSize, setFileSize] = useState(0);
  const [isHeic, setIsHeic] = useState(false);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewBroken, setPreviewBroken] = useState(false);
  const [extracted, setExtracted] = useState("");
  const [outputView, setOutputView] = useState<"preview" | "raw">("preview");
  const [copiedOutput, setCopiedOutput] = useState(false);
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
  const [hoveredTileId, setHoveredTileId] = useState<string | null>(null);
  const [selectedTileId, setSelectedTileId] = useState<string | null>(null);

  const [routeConf, setRouteConf] = useState("0.72");
  const [routeSelectable, setRouteSelectable] = useState(true);
  const [routeTable, setRouteTable] = useState(false);
  const [routeDecision, setRouteDecision] = useState<{
    engine?: string;
    escalate_vlm?: boolean;
  } | null>(null);

  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    };
  }, [previewUrl]);

  const numericW = Math.max(256, Number(imgWidth) || 4096);
  const numericH = Math.max(256, Number(imgHeight) || 2896);
  const numericTile = Math.max(128, Number(tileSize) || 1024);
  const numericOverlap = Math.max(0, Math.min(0.6, Number(overlap) || 0));

  const previewTiles = useMemo(
    () => computePreviewTiles(numericW, numericH, numericTile, numericOverlap),
    [numericW, numericH, numericTile, numericOverlap],
  );

  const displayedTiles: TileRect[] = useMemo(() => {
    if (tilePlan?.tiles && tilePlan.tiles.length > 0) {
      return tilePlan.tiles.map((t, i) => ({
        tile_id: t.tile_id || `tile-${i}`,
        x: Number(t.x) || 0,
        y: Number(t.y) || 0,
        width: Number(t.width) || numericTile,
        height: Number(t.height) || numericTile,
      }));
    }
    return previewTiles;
  }, [tilePlan, previewTiles, numericTile]);

  const activeTileId = hoveredTileId ?? selectedTileId ?? displayedTiles[0]?.tile_id ?? null;
  const activeTile = useMemo(
    () => displayedTiles.find((t) => t.tile_id === activeTileId) ?? null,
    [displayedTiles, activeTileId],
  );
  const activeTileOverlap = useMemo(
    () => (activeTile ? computeTileOverlapPct(activeTile, displayedTiles) : 0),
    [activeTile, displayedTiles],
  );

  const confValue = Math.max(0, Math.min(1, Number.isFinite(Number(routeConf)) ? Number(routeConf) : 0.72));
  const THRESHOLD = 0.8;

  async function processFile(file: File) {
    if (isReviewer || busy) return;
    setError("");
    setIndexed(false);
    setPreviewBroken(false);
    setFileName(file.name);
    setFileSize(file.size);
    const heicMatch = /\.(heic|heif)$/i.test(file.name) || /image\/hei[cf]/i.test(file.type);
    setIsHeic(heicMatch);

    if (previewUrl) URL.revokeObjectURL(previewUrl);
    if (!heicMatch) {
      setPreviewUrl(URL.createObjectURL(file));
    } else {
      setPreviewUrl(null);
    }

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
      setOutputView("preview");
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

  function clearSelectedFile() {
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    setPreviewUrl(null);
    setPreviewBroken(false);
    setFileName("");
    setFileSize(0);
    setIsHeic(false);
    setExtracted("");
    setTags([]);
    setIndexed(false);
  }

  async function handleCopyOutput() {
    if (!extracted) return;
    try {
      await navigator.clipboard.writeText(extracted);
      setCopiedOutput(true);
      window.setTimeout(() => setCopiedOutput(false), 1600);
    } catch {
      // ignore clipboard errors
    }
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
      const res = await runWorker(session.token, {
        worker: "ocr",
        action: "plan_pid_tiles",
        args: {
          image_width: Number(imgWidth) || 4096,
          image_height: Number(imgHeight) || 2896,
          tile_size: Number(tileSize) || 1024,
          overlap_ratio: Number(overlap) || 0.15,
        },
      });
      const plan = (res.result ?? res) as typeof tilePlan;
      setTilePlan(plan);
      setSelectedTileId(plan?.tiles?.[0]?.tile_id ?? null);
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
      const res = await runWorker(session.token, {
        worker: "ocr",
        action: "route_page",
        args: {
          has_selectable_text: routeSelectable,
          avg_confidence: Number(routeConf) || 0.72,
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

  // SVG Canvas geometry
  const svgPadX = 48;
  const svgPadY = 36;
  const canvasBoxW = 680;
  const canvasBoxH = 380;
  const innerW = canvasBoxW - svgPadX * 2;
  const innerH = canvasBoxH - svgPadY * 2;
  const scale = Math.min(innerW / numericW, innerH / numericH);
  const drawW = numericW * scale;
  const drawH = numericH * scale;
  const originX = (canvasBoxW - drawW) / 2;
  const originY = (canvasBoxH - drawH) / 2;

  return (
    <div className="space-y-8">
      <header className="animate-enter space-y-5">
        <div className="space-y-2">
          <h1 className="font-editorial text-[34px] leading-tight text-[#141310]">
            OCR &amp; P&amp;ID Studio
          </h1>
          <p className="max-w-2xl text-[14px] text-[#5c5950]">
            Extract structured Markdown, tables, LaTeX formulas, and equipment
            tags locally using{" "}
            <span className="font-mono-data text-[#2d2b26]">glm-ocr:q8_0</span>.
          </p>
        </div>

        {/* Underlined tab switch */}
        <nav
          aria-label="OCR Studio views"
          className="flex items-center gap-6 border-b border-[#e4e1d8]"
        >
          <button
            type="button"
            onClick={() => setTab("extract")}
            className={`tab-underline inline-flex items-center gap-2 border-b-2 pb-3 text-[13px] font-medium transition-colors ${
              tab === "extract"
                ? "border-[#141310] text-[#141310]"
                : "border-transparent text-[#5c5950] hover:text-[#141310]"
            }`}
          >
            <ScanIcon className="h-4 w-4" />
            Extract Document
          </button>
          <button
            type="button"
            onClick={() => setTab("tiler")}
            className={`tab-underline inline-flex items-center gap-2 border-b-2 pb-3 text-[13px] font-medium transition-colors ${
              tab === "tiler"
                ? "border-[#141310] text-[#141310]"
                : "border-transparent text-[#5c5950] hover:text-[#141310]"
            }`}
          >
            <TableIcon className="h-4 w-4" />
            P&amp;ID Tiler &amp; Page Router
          </button>
        </nav>
      </header>

      {isReviewer && (
        <div className="rounded-lg border border-[#e8d7a6] bg-[#f8f0da] px-4 py-3 text-[13px] text-[#7a5200]">
          Reviewer role is read-only — document extraction, indexing, tile
          planning, and routing calls are disabled.
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="rounded-lg border border-[#ebc8c7] bg-[#f9e7e7] px-4 py-3 text-[13px] text-[#8c2624]"
        >
          {error}
        </div>
      )}

      {/* TAB 1: SPLIT-PANE EXTRACT DOCUMENT */}
      {tab === "extract" && (
        <section className="animate-enter stagger-1 grid grid-cols-1 gap-6 lg:grid-cols-[380px_1fr] lg:items-start">
          {/* Left intake console */}
          <div className="space-y-5">
            <div className="surface-card overflow-hidden">
              <div className="border-b border-[#e4e1d8] bg-[#f2f0ea] px-4 py-2.5">
                <h2 className="text-[12px] font-semibold text-[#141310]">
                  Extraction Mode
                </h2>
              </div>
              <div className="divide-y divide-[#e4e1d8]">
                {OCR_TASKS.map((t) => {
                  const active = task === t.id;
                  return (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => setTask(t.id)}
                      className={`flex w-full items-start justify-between gap-3 px-4 py-3 text-left transition-colors ${
                        active
                          ? "bg-[#e5f0f7]/60 text-[#141310]"
                          : "bg-white text-[#2d2b26] hover:bg-[#f8f7f3]"
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="text-[13px] font-medium text-[#141310]">
                          {t.label}
                        </div>
                        <div className="mt-0.5 text-[12px] text-[#5c5950]">
                          {t.hint}
                        </div>
                      </div>
                      <span
                        className={`mt-1 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${
                          active
                            ? "border-[#1b5073] bg-[#1b5073] text-white"
                            : "border-[#cfcbc0] bg-white"
                        }`}
                      >
                        {active && <CheckIcon className="h-2.5 w-2.5" />}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Tactile Drafting Intake Zone */}
            <div
              onDragOver={(e) => {
                e.preventDefault();
                if (!isReviewer) setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={handleDrop}
              className={`drafting-grid relative flex flex-col items-center justify-center gap-3 rounded-xl border border-dashed px-6 py-8 text-center transition-colors ${
                dragging
                  ? "border-[#1b5073] bg-[#e5f0f7]/50"
                  : "border-[#cfcbc0] bg-[#f8f7f3]"
              }`}
            >
              {/* Registration corner ticks */}
              <span
                aria-hidden="true"
                className="pointer-events-none absolute top-2 left-2 h-3 w-3 border-t border-l border-[#6f6b61]"
              />
              <span
                aria-hidden="true"
                className="pointer-events-none absolute top-2 right-2 h-3 w-3 border-t border-r border-[#6f6b61]"
              />
              <span
                aria-hidden="true"
                className="pointer-events-none absolute bottom-2 left-2 h-3 w-3 border-b border-l border-[#6f6b61]"
              />
              <span
                aria-hidden="true"
                className="pointer-events-none absolute bottom-2 right-2 h-3 w-3 border-b border-r border-[#6f6b61]"
              />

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

              {previewUrl && !previewBroken ? (
                <div className="w-full overflow-hidden rounded-lg border border-[#e4e1d8] bg-white p-1.5">
                  <img
                    src={previewUrl}
                    alt={`Preview of ${fileName}`}
                    onError={() => setPreviewBroken(true)}
                    className="mx-auto max-h-44 w-full rounded object-contain bg-[#f2f0ea]"
                  />
                </div>
              ) : (
                <div className="flex h-11 w-11 items-center justify-center rounded-lg border border-[#e4e1d8] bg-white text-[#5c5950]">
                  {isHeic ? (
                    <ImageIcon className="h-5 w-5" />
                  ) : (
                    <UploadIcon className="h-5 w-5" />
                  )}
                </div>
              )}

              <div className="space-y-1">
                <div className="text-[13.5px] font-medium text-[#141310]">
                  {busy
                    ? `Extracting ${fileName}...`
                    : isHeic && fileName
                      ? "HEIC image ready for local conversion"
                      : "Drop a scan, table, or P&ID drawing"}
                </div>
                <p className="text-[12px] text-[#5c5950]">
                  PNG, JPG, WebP, and HEIC/HEIF (auto-converted locally)
                </p>
              </div>

              <button
                type="button"
                disabled={isReviewer || busy}
                onClick={() => fileInputRef.current?.click()}
                className="btn-press btn-primary mt-1 inline-flex items-center gap-1.5 px-4 py-2 text-[12px] font-medium"
              >
                <UploadIcon className="h-3.5 w-3.5" />
                {busy ? "Extracting..." : fileName ? "Replace image" : "Choose image"}
              </button>
            </div>

            {/* Active file chip */}
            {fileName && (
              <div className="surface-inset flex items-center justify-between gap-3 rounded-lg border border-[#e4e1d8] bg-[#f2f0ea] px-3.5 py-2.5">
                <div className="min-w-0">
                  <div className="truncate text-[12.5px] font-medium text-[#141310]">
                    {fileName}
                  </div>
                  <div className="font-mono-data mt-0.5 text-[11px] text-[#5c5950]">
                    {formatBytes(fileSize)}
                    {isHeic ? " · HEIC/HEIF local decode" : ""} ·{" "}
                    {task.replace(":", "")}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={clearSelectedFile}
                  aria-label="Clear selected file"
                  className="btn-press btn-ghost p-1 text-[#5c5950] hover:text-[#141310]"
                >
                  <CloseIcon className="h-3.5 w-3.5" />
                </button>
              </div>
            )}
          </div>

          {/* Right editorial output sheet */}
          <div className="surface-card overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#e4e1d8] bg-[#f2f0ea] px-5 py-3">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-[12.5px] font-semibold text-[#141310]">
                  Extraction Sheet
                </h2>
                {extracted && <Badge tone="green">glm-ocr:q8_0</Badge>}
                {extracted && (
                  <span className="font-mono-data text-[11px] text-[#5c5950]">
                    {extracted.split(/\r?\n/).length} lines
                  </span>
                )}
              </div>

              {extracted && (
                <div className="flex flex-wrap items-center gap-2">
                  <div className="inline-flex rounded-md border border-[#e4e1d8] bg-white p-0.5">
                    <button
                      type="button"
                      onClick={() => setOutputView("preview")}
                      className={`rounded px-2.5 py-1 text-[11px] font-medium transition-colors ${
                        outputView === "preview"
                          ? "bg-[#141310] text-white"
                          : "text-[#5c5950] hover:text-[#141310]"
                      }`}
                    >
                      Preview
                    </button>
                    <button
                      type="button"
                      onClick={() => setOutputView("raw")}
                      className={`rounded px-2.5 py-1 text-[11px] font-medium transition-colors ${
                        outputView === "raw"
                          ? "bg-[#141310] text-white"
                          : "text-[#5c5950] hover:text-[#141310]"
                      }`}
                    >
                      Raw
                    </button>
                  </div>

                  <button
                    type="button"
                    onClick={() => void handleCopyOutput()}
                    className="btn-press btn-secondary inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-medium"
                  >
                    {copiedOutput ? (
                      <>
                        <CheckIcon className="h-3.5 w-3.5 text-[#23533a]" />
                        <span className="text-[#23533a]">Copied</span>
                      </>
                    ) : (
                      <>
                        <CopyIcon className="h-3.5 w-3.5" />
                        Copy
                      </>
                    )}
                  </button>

                  {indexed ? (
                    <Badge tone="green">Indexed in RAG</Badge>
                  ) : (
                    <button
                      type="button"
                      disabled={isReviewer}
                      onClick={() => void handleIndexIntoRag()}
                      className="btn-press btn-secondary px-2.5 py-1 text-[11px] font-medium"
                    >
                      Index into RAG
                    </button>
                  )}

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
              )}
            </div>

            {extracted ? (
              <div className="divide-y divide-[#e4e1d8]">
                {tags.length > 0 && (
                  <div className="flex flex-wrap items-center gap-2 bg-[#f8f7f3] px-5 py-3">
                    <span className="text-[11px] font-medium text-[#5c5950]">
                      Detected equipment tags:
                    </span>
                    {tags.map((tag) => (
                      <button
                        key={tag}
                        type="button"
                        onClick={() =>
                          onAskWorkbench(
                            `Inspect equipment tag "${tag}" found in OCR extraction "${fileName}". Check limits, risks, and maintenance notes from this excerpt:\n\n${extracted}`,
                          )
                        }
                        title={`Open Workbench to inspect ${tag}`}
                        className="btn-press font-mono-data inline-flex items-center rounded-full border border-[#c5ddec] bg-[#e5f0f7] px-2.5 py-0.5 text-[11px] font-medium text-[#1b5073] hover:border-[#1b5073]"
                      >
                        {tag}
                      </button>
                    ))}
                  </div>
                )}

                <div className="min-h-[360px] bg-white p-6">
                  {outputView === "preview" ? (
                    <MarkdownRenderer content={extracted} />
                  ) : (
                    <pre className="font-mono-data whitespace-pre-wrap break-words rounded-lg bg-[#f2f0ea] p-4 text-[12.5px] leading-relaxed text-[#2d2b26]">
                      {extracted}
                    </pre>
                  )}
                </div>
              </div>
            ) : (
              <div className="flex min-h-[380px] flex-col items-center justify-center gap-3 bg-white px-6 py-16 text-center">
                <div className="flex h-12 w-12 items-center justify-center rounded-full border border-[#e4e1d8] bg-[#f8f7f3] text-[#6f6b61]">
                  <ScanIcon className="h-5 w-5" />
                </div>
                <div className="space-y-1">
                  <div className="font-editorial text-[20px] text-[#141310]">
                    {busy ? "Reading document locally..." : "Ready to transcribe"}
                  </div>
                  <p className="max-w-sm text-[13px] text-[#5c5950]">
                    Upload a document scan on the left. Structured Markdown,
                    equipment tag chips, and RAG indexing controls will appear
                    here.
                  </p>
                </div>
              </div>
            )}
          </div>
        </section>
      )}

      {/* TAB 2: INTERACTIVE P&ID TILER & PAGE ROUTER */}
      {tab === "tiler" && (
        <section className="animate-enter stagger-1 space-y-6">
          {/* Interactive P&ID Tile Canvas Card */}
          <div className="surface-card overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#e4e1d8] bg-[#f2f0ea] px-5 py-3">
              <div className="flex flex-wrap items-center gap-2.5">
                <h2 className="text-[13px] font-semibold text-[#141310]">
                  Overlapping P&amp;ID Tile Planner
                </h2>
                {tilePlan ? (
                  <Badge tone="green">
                    Worker verified · {tilePlan.count ?? displayedTiles.length} tiles
                  </Badge>
                ) : (
                  <Badge tone="yellow">
                    Client preview · click Plan Tiles to verify via worker
                  </Badge>
                )}
              </div>
              <button
                type="button"
                disabled={isReviewer || busy}
                onClick={() => void handlePlanTiles()}
                className="btn-press btn-primary px-4 py-1.5 text-[12px] font-medium"
              >
                {busy ? "Planning..." : "Plan Tiles"}
              </button>
            </div>

            <div className="grid grid-cols-1 divide-y divide-[#e4e1d8] lg:grid-cols-[260px_1fr] lg:divide-x lg:divide-y-0">
              {/* Geometry parameters */}
              <div className="space-y-4 bg-white p-5">
                <div className="grid grid-cols-2 gap-3 lg:grid-cols-1">
                  <label className="block space-y-1 text-[12px] font-medium text-[#5c5950]">
                    <span>Drawing width (px)</span>
                    <input
                      value={imgWidth}
                      onChange={(e) => {
                        setImgWidth(e.target.value);
                        setTilePlan(null);
                      }}
                      className="input-archival font-mono-data w-full px-3 py-1.5 text-[13px]"
                    />
                  </label>
                  <label className="block space-y-1 text-[12px] font-medium text-[#5c5950]">
                    <span>Drawing height (px)</span>
                    <input
                      value={imgHeight}
                      onChange={(e) => {
                        setImgHeight(e.target.value);
                        setTilePlan(null);
                      }}
                      className="input-archival font-mono-data w-full px-3 py-1.5 text-[13px]"
                    />
                  </label>
                  <label className="block space-y-1 text-[12px] font-medium text-[#5c5950]">
                    <span>Tile size (px)</span>
                    <input
                      value={tileSize}
                      onChange={(e) => {
                        setTileSize(e.target.value);
                        setTilePlan(null);
                      }}
                      className="input-archival font-mono-data w-full px-3 py-1.5 text-[13px]"
                    />
                  </label>
                  <label className="block space-y-1 text-[12px] font-medium text-[#5c5950]">
                    <span>Overlap ratio (0 – 0.6)</span>
                    <input
                      value={overlap}
                      onChange={(e) => {
                        setOverlap(e.target.value);
                        setTilePlan(null);
                      }}
                      className="input-archival font-mono-data w-full px-3 py-1.5 text-[13px]"
                    />
                  </label>
                </div>

                {/* Coordinate readout strip */}
                <div className="rounded-lg bg-[#f2f0ea] p-3.5">
                  <div className="text-[11px] font-medium text-[#5c5950]">
                    Selected tile readout
                  </div>
                  {activeTile ? (
                    <dl className="font-mono-data mt-2 grid grid-cols-2 gap-x-2 gap-y-1.5 text-[11.5px] tabular-nums">
                      <dt className="text-[#6f6b61]">tile_id</dt>
                      <dd className="text-right font-semibold text-[#1b5073]">
                        {activeTile.tile_id}
                      </dd>
                      <dt className="text-[#6f6b61]">origin</dt>
                      <dd className="text-right text-[#141310]">
                        {activeTile.x}, {activeTile.y}
                      </dd>
                      <dt className="text-[#6f6b61]">size</dt>
                      <dd className="text-right text-[#141310]">
                        {activeTile.width} × {activeTile.height}
                      </dd>
                      <dt className="text-[#6f6b61]">overlap</dt>
                      <dd className="text-right text-[#23533a]">
                        {activeTileOverlap.toFixed(1)}%
                      </dd>
                    </dl>
                  ) : (
                    <div className="mt-2 text-[12px] text-[#6f6b61]">
                      Hover or click any tile on the canvas.
                    </div>
                  )}
                </div>
              </div>

              {/* Pure-SVG Drafting Canvas */}
              <div className="space-y-3 bg-white p-5">
                <div className="drafting-grid overflow-hidden rounded-lg border border-[#e4e1d8] bg-[#f8f7f3]">
                  <svg
                    viewBox={`0 0 ${canvasBoxW} ${canvasBoxH}`}
                    className="h-auto w-full select-none"
                    role="img"
                    aria-label={`P&ID tile geometry canvas showing ${displayedTiles.length} overlapping tiles over ${numericW} by ${numericH} pixels`}
                  >
                    {/* Drawing outer boundary */}
                    <rect
                      x={originX}
                      y={originY}
                      width={drawW}
                      height={drawH}
                      fill="#ffffff"
                      stroke="#141310"
                      strokeWidth="1.25"
                    />

                    {/* Top width dimension line */}
                    <line
                      x1={originX}
                      y1={originY - 14}
                      x2={originX + drawW}
                      y2={originY - 14}
                      stroke="#6f6b61"
                      strokeWidth="0.9"
                    />
                    <line x1={originX} y1={originY - 19} x2={originX} y2={originY - 9} stroke="#6f6b61" strokeWidth="0.9" />
                    <line
                      x1={originX + drawW}
                      y1={originY - 19}
                      x2={originX + drawW}
                      y2={originY - 9}
                      stroke="#6f6b61"
                      strokeWidth="0.9"
                    />
                    <text
                      x={originX + drawW / 2}
                      y={originY - 18}
                      textAnchor="middle"
                      fontSize="10.5"
                      fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                      fill="#5c5950"
                    >
                      {numericW} px
                    </text>

                    {/* Left height dimension line */}
                    <line
                      x1={originX - 14}
                      y1={originY}
                      x2={originX - 14}
                      y2={originY + drawH}
                      stroke="#6f6b61"
                      strokeWidth="0.9"
                    />
                    <line x1={originX - 19} y1={originY} x2={originX - 9} y2={originY} stroke="#6f6b61" strokeWidth="0.9" />
                    <line
                      x1={originX - 19}
                      y1={originY + drawH}
                      x2={originX - 9}
                      y2={originY + drawH}
                      stroke="#6f6b61"
                      strokeWidth="0.9"
                    />
                    <text
                      x={originX - 20}
                      y={originY + drawH / 2}
                      textAnchor="middle"
                      fontSize="10.5"
                      fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                      fill="#5c5950"
                      transform={`rotate(-90 ${originX - 20} ${originY + drawH / 2})`}
                    >
                      {numericH} px
                    </text>

                    {/* Non-active tiles */}
                    {displayedTiles.map((t) => {
                      const isActive = t.tile_id === activeTileId;
                      if (isActive) return null;
                      const rx = originX + t.x * scale;
                      const ry = originY + t.y * scale;
                      const rw = t.width * scale;
                      const rh = t.height * scale;
                      return (
                        <g
                          key={t.tile_id}
                          onMouseEnter={() => setHoveredTileId(t.tile_id)}
                          onMouseLeave={() => setHoveredTileId(null)}
                          onClick={() => setSelectedTileId(t.tile_id)}
                          className="cursor-pointer"
                        >
                          <rect
                            x={rx}
                            y={ry}
                            width={rw}
                            height={rh}
                            fill="#1b5073"
                            fillOpacity="0.06"
                            stroke="#1b5073"
                            strokeOpacity="0.45"
                            strokeWidth="0.9"
                          />
                          {rw > 48 && rh > 34 && (() => {
                            const labelX = rx + rw / 2;
                            const isBottomClipped = t.y > 0 && rh < numericTile * scale * 0.85;
                            const labelY = isBottomClipped ? ry + rh - 10 : ry + rh / 2 + 3.5;
                            return (
                              <g pointerEvents="none">
                                <rect
                                  x={labelX - 19}
                                  y={labelY - 9}
                                  width={38}
                                  height={13}
                                  rx={3}
                                  fill="#f8f7f3"
                                  fillOpacity="0.9"
                                />
                                <text
                                  x={labelX}
                                  y={labelY}
                                  textAnchor="middle"
                                  fontSize="9.5"
                                  fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                                  fill="#1b5073"
                                  fillOpacity="0.85"
                                >
                                  {t.tile_id}
                                </text>
                              </g>
                            );
                          })()}
                        </g>
                      );
                    })}

                    {/* Active tile drawn on top */}
                    {activeTile && (
                      <g
                        onClick={() => setSelectedTileId(activeTile.tile_id)}
                        className="cursor-pointer"
                      >
                        <rect
                          x={originX + activeTile.x * scale}
                          y={originY + activeTile.y * scale}
                          width={activeTile.width * scale}
                          height={activeTile.height * scale}
                          fill="#1b5073"
                          fillOpacity="0.22"
                          stroke="#1b5073"
                          strokeWidth="1.8"
                        />
                        {activeTile.width * scale > 44 && activeTile.height * scale > 22 && (
                          <text
                            x={originX + (activeTile.x + activeTile.width / 2) * scale}
                            y={originY + (activeTile.y + activeTile.height / 2) * scale + 3.5}
                            textAnchor="middle"
                            fontSize="10"
                            fontWeight="600"
                            fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                            fill="#141310"
                          >
                            {activeTile.tile_id}
                          </text>
                        )}
                      </g>
                    )}
                  </svg>
                </div>

                {/* Compact tile chip index */}
                <div className="flex flex-wrap items-center gap-1.5">
                  {displayedTiles.slice(0, 24).map((t) => {
                    const active = t.tile_id === activeTileId;
                    return (
                      <button
                        key={t.tile_id}
                        type="button"
                        onMouseEnter={() => setHoveredTileId(t.tile_id)}
                        onMouseLeave={() => setHoveredTileId(null)}
                        onClick={() => setSelectedTileId(t.tile_id)}
                        className={`font-mono-data rounded border px-2 py-0.5 text-[11px] transition-colors ${
                          active
                            ? "border-[#1b5073] bg-[#e5f0f7] font-medium text-[#1b5073]"
                            : "border-[#e4e1d8] bg-[#f8f7f3] text-[#5c5950] hover:border-[#cfcbc0] hover:text-[#141310]"
                        }`}
                      >
                        {t.tile_id}
                      </button>
                    );
                  })}
                  {displayedTiles.length > 24 && (
                    <span className="font-mono-data px-1 text-[11px] text-[#6f6b61]">
                      +{displayedTiles.length - 24} more
                    </span>
                  )}
                </div>
              </div>
            </div>
          </div>

          {/* Page Engine Router with Visual Threshold Meter */}
          <div className="surface-card overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#e4e1d8] bg-[#f2f0ea] px-5 py-3">
              <h2 className="text-[13px] font-semibold text-[#141310]">
                Page Engine Router (Digital / OCR / VLM)
              </h2>
              <button
                type="button"
                disabled={isReviewer || busy}
                onClick={() => void handleRoutePage()}
                className="btn-press btn-primary px-4 py-1.5 text-[12px] font-medium"
              >
                Evaluate Route
              </button>
            </div>

            <div className="space-y-6 bg-white p-6">
              {/* Visual threshold meter */}
              <div className="space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2 text-[12px]">
                  <span className="font-medium text-[#141310]">
                    OCR confidence vs escalation threshold
                  </span>
                  <span className="font-mono-data tabular-nums text-[#5c5950]">
                    conf{" "}
                    <strong className="text-[#141310]">
                      {confValue.toFixed(2)}
                    </strong>{" "}
                    · threshold{" "}
                    <strong className="text-[#141310]">0.80</strong>
                  </span>
                </div>

                {/* Bar meter */}
                <div className="relative pt-5 pb-4">
                  <div
                    className="font-mono-data absolute top-0 -translate-x-1/2 text-[10.5px] font-medium text-[#7a5200]"
                    style={{ left: `${THRESHOLD * 100}%` }}
                  >
                    0.80 threshold
                  </div>
                  <div className="relative h-5 w-full overflow-hidden rounded-full border border-[#e4e1d8] bg-[#f2f0ea]">
                    <div
                      className="h-full transition-all duration-150"
                      style={{
                        width: `${confValue * 100}%`,
                        backgroundColor:
                          confValue >= THRESHOLD && !routeTable
                            ? "#cfe0d4"
                            : "#c5ddec",
                      }}
                    />
                    <div
                      aria-hidden="true"
                      className="absolute top-0 bottom-0 w-0.5 bg-[#7a5200]"
                      style={{ left: `${THRESHOLD * 100}%` }}
                    />
                    <div
                      aria-hidden="true"
                      className="absolute top-1/2 h-3.5 w-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white bg-[#141310]"
                      style={{ left: `${confValue * 100}%` }}
                    />
                  </div>
                  <div className="font-mono-data mt-1.5 flex justify-between text-[10.5px] tabular-nums text-[#6f6b61]">
                    <span>0.00</span>
                    <span>0.25</span>
                    <span>0.50</span>
                    <span>0.75</span>
                    <span>1.00</span>
                  </div>
                </div>

                {/* Synchronized full-width slider aligned directly with meter bar + compact numeric input */}
                <div className="space-y-2.5">
                  <input
                    type="range"
                    min="0"
                    max="1"
                    step="0.01"
                    value={confValue}
                    onChange={(e) => setRouteConf(Number(e.target.value).toFixed(2))}
                    aria-label="Average OCR confidence slider"
                    className="h-1.5 w-full cursor-pointer appearance-none rounded-full bg-[#e4e1d8] accent-[#141310]"
                  />
                  <div className="flex items-center justify-between text-[11px] text-[#5c5950]">
                    <span>Exact confidence value (0.00 – 1.00)</span>
                    <input
                      type="number"
                      min="0"
                      max="1"
                      step="0.01"
                      value={routeConf}
                      onChange={(e) => setRouteConf(e.target.value)}
                      aria-label="Average OCR confidence numeric input"
                      className="input-archival font-mono-data w-20 px-2.5 py-1 text-center text-[12px] tabular-nums"
                    />
                  </div>
                </div>
              </div>

              {/* Tactile toggle switches */}
              <div className="grid grid-cols-1 gap-3 border-t border-[#e4e1d8] pt-5 sm:grid-cols-2">
                <button
                  type="button"
                  role="switch"
                  aria-checked={routeSelectable}
                  onClick={() => setRouteSelectable((v) => !v)}
                  className="flex items-center justify-between gap-4 rounded-lg border border-[#e4e1d8] bg-[#f8f7f3] px-4 py-3 text-left transition-colors hover:border-[#cfcbc0]"
                >
                  <div>
                    <div className="text-[13px] font-medium text-[#141310]">
                      Selectable text layer
                    </div>
                    <div className="font-mono-data text-[11px] text-[#5c5950]">
                      has_selectable_text
                    </div>
                  </div>
                  <span
                    className={`relative inline-flex h-5 w-9 shrink-0 rounded-full border transition-colors ${
                      routeSelectable
                        ? "border-[#141310] bg-[#141310]"
                        : "border-[#cfcbc0] bg-[#ebe8e0]"
                    }`}
                  >
                    <span
                      className={`absolute top-0.5 h-3.5 w-3.5 rounded-full bg-white transition-transform ${
                        routeSelectable ? "translate-x-4" : "translate-x-0.5"
                      }`}
                    />
                  </span>
                </button>

                <button
                  type="button"
                  role="switch"
                  aria-checked={routeTable}
                  onClick={() => setRouteTable((v) => !v)}
                  className="flex items-center justify-between gap-4 rounded-lg border border-[#e4e1d8] bg-[#f8f7f3] px-4 py-3 text-left transition-colors hover:border-[#cfcbc0]"
                >
                  <div>
                    <div className="text-[13px] font-medium text-[#141310]">
                      Complex table / drawing
                    </div>
                    <div className="font-mono-data text-[11px] text-[#5c5950]">
                      has_complex_table
                    </div>
                  </div>
                  <span
                    className={`relative inline-flex h-5 w-9 shrink-0 rounded-full border transition-colors ${
                      routeTable
                        ? "border-[#141310] bg-[#141310]"
                        : "border-[#cfcbc0] bg-[#ebe8e0]"
                    }`}
                  >
                    <span
                      className={`absolute top-0.5 h-3.5 w-3.5 rounded-full bg-white transition-transform ${
                        routeTable ? "translate-x-4" : "translate-x-0.5"
                      }`}
                    />
                  </span>
                </button>
              </div>

              {/* Routing decision readout */}
              {routeDecision && (
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[#e4e1d8] bg-[#f2f0ea] px-4 py-3.5">
                  <div className="flex flex-wrap items-center gap-2.5">
                    <Badge tone={routeDecision.escalate_vlm ? "blue" : "green"}>
                      Engine: {routeDecision.engine || "ocr"}
                    </Badge>
                    <span className="text-[13px] text-[#2d2b26]">
                      {routeDecision.escalate_vlm
                        ? "Escalates to Vision model (qwen3.5:9b / gemma4:26b)"
                        : "Handled locally without heavy VLM escalation"}
                    </span>
                  </div>
                  <Badge tone={routeDecision.escalate_vlm ? "blue" : "neutral"}>
                    {routeDecision.escalate_vlm ? "VLM Escalation" : "Fast Path"}
                  </Badge>
                </div>
              )}
            </div>
          </div>
        </section>
      )}
    </div>
  );
}
