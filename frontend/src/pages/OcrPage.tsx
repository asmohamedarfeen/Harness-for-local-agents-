import { useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import { Badge, type BadgeTone } from "../components/Badge";
import { CheckIcon, CloseIcon, CopyIcon, RefreshIcon, ScanIcon, TableIcon, UploadIcon } from "../components/Icons";
import { MarkdownRenderer } from "../components/MarkdownRenderer";
import { runWorker } from "../services/api";
import type { OcrDocumentResult, OcrPageResult, Session } from "../types/api";

interface OcrPageProps {
  session: Session;
  onAskWorkbench: (prompt: string) => void;
  onBusyChange?: (busy: boolean) => void;
}

interface TileRect {
  tile_id: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

const OCR_TASKS = [
  { id: "Text Recognition:", label: "Text" },
  { id: "Table Recognition:", label: "Table" },
  { id: "Formula Recognition:", label: "Formula" },
];

const formatBytes = (b: number) =>
  b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(1)} KB` : `${(b / 1048576).toFixed(1)} MB`;

function computePreviewTiles(w: number, h: number, size: number, overlap: number): TileRect[] {
  const safeW = Math.max(256, Math.min(32000, Math.round(w) || 4096));
  const safeH = Math.max(256, Math.min(32000, Math.round(h) || 2896));
  const safeTile = Math.max(128, Math.min(Math.max(safeW, safeH), Math.round(size) || 1024));
  const stride = Math.max(64, Math.round(safeTile * (1 - Math.max(0, Math.min(0.6, overlap || 0)))));
  const axis = (len: number) => {
    const out: number[] = [];
    for (let p = 0; p < len; p += stride) {
      out.push(p);
      if (p + safeTile >= len) break;
    }
    return out;
  };
  const tiles: TileRect[] = [];
  for (const [r, y] of axis(safeH).entries()) {
    for (const [c, x] of axis(safeW).entries()) {
      tiles.push({ tile_id: `r${r}-c${c}`, x, y, width: Math.min(safeTile, safeW - x), height: Math.min(safeTile, safeH - y) });
      if (tiles.length >= 120) return tiles;
    }
  }
  return tiles;
}

function tileOverlapPct(tile: TileRect, all: TileRect[]): number {
  const area = tile.width * tile.height;
  if (area <= 0) return 0;
  let maxRatio = 0;
  for (const o of all) {
    if (o.tile_id === tile.tile_id) continue;
    const ix = Math.max(0, Math.min(tile.x + tile.width, o.x + o.width) - Math.max(tile.x, o.x));
    const iy = Math.max(0, Math.min(tile.y + tile.height, o.y + o.height) - Math.max(tile.y, o.y));
    maxRatio = Math.max(maxRatio, (ix * iy) / area);
  }
  return maxRatio * 100;
}

function countGrid(tiles: TileRect[]): string {
  const ys = new Set(tiles.map((t) => t.y)).size;
  const xs = new Set(tiles.map((t) => t.x)).size;
  return `${xs}×${ys}`;
}

function provenanceBadgeMeta(
  engine?: string,
  escalated?: boolean,
): { label: string; tone: BadgeTone; title: string } | null {
  const raw = (engine ?? "").trim().toLowerCase();
  if (escalated || raw === "vlm-escalated" || raw.includes("vlm")) {
    return {
      label: "vlm-escalated",
      tone: "yellow",
      title: "Escalated to VLM fallback for low-confidence or complex layout",
    };
  }
  if (raw === "glm-ocr" || raw.includes("glm")) {
    return {
      label: "glm-ocr",
      tone: "green",
      title: "Extracted by local GLM-OCR model",
    };
  }
  if (raw === "digital" || raw.includes("digital") || raw.includes("pymupdf")) {
    return {
      label: "digital",
      tone: "blue",
      title: "Extracted directly from embedded digital PDF text",
    };
  }
  if (raw) {
    return { label: raw, tone: "neutral", title: `Extraction engine: ${raw}` };
  }
  return null;
}

function normalizePageNo(page: OcrPageResult, index: number): number {
  const candidate = Number(page.page_no ?? page.page);
  return Number.isFinite(candidate) && candidate > 0 ? candidate : index + 1;
}

function dedupeTags(lists: Array<string[] | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      const tag = String(raw || "").trim();
      if (!tag || seen.has(tag)) continue;
      seen.add(tag);
      out.push(tag);
    }
  }
  return out;
}

export function OcrPage({ session, onAskWorkbench, onBusyChange }: OcrPageProps) {
  const isReviewer = session.role === "reviewer";
  const fileRef = useRef<HTMLInputElement>(null);

  const [tab, setTab] = useState<"extract" | "tiler">("extract");
  const [task, setTask] = useState(OCR_TASKS[0].id);
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [fileName, setFileName] = useState("");
  const [fileSize, setFileSize] = useState(0);
  const [isHeic, setIsHeic] = useState(false);
  const [isPdf, setIsPdf] = useState(false);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewBroken, setPreviewBroken] = useState(false);
  const [extracted, setExtracted] = useState("");
  const [outputView, setOutputView] = useState<"preview" | "raw">("preview");
  const [copied, setCopied] = useState(false);
  const [tags, setTags] = useState<string[]>([]);
  const [docEngine, setDocEngine] = useState("");
  const [docQuality, setDocQuality] = useState<number | null>(null);
  const [docEscalated, setDocEscalated] = useState(false);
  const [pages, setPages] = useState<OcrPageResult[]>([]);
  const [selectedPageIdx, setSelectedPageIdx] = useState<number | "all">("all");
  const [indexed, setIndexed] = useState(false);
  const [error, setError] = useState("");

  const [imgWidth, setImgWidth] = useState("4096");
  const [imgHeight, setImgHeight] = useState("2896");
  const [tileSize, setTileSize] = useState("1024");
  const [overlap, setOverlap] = useState("0.15");
  const [tilePlan, setTilePlan] = useState<{ count?: number; tiles?: Array<Partial<TileRect>> } | null>(null);
  const [hoverId, setHoverId] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const [routeConf, setRouteConf] = useState("0.72");
  const [routeSelectable, setRouteSelectable] = useState(true);
  const [routeTable, setRouteTable] = useState(false);
  const [routeDecision, setRouteDecision] = useState<{ engine?: string; escalate_vlm?: boolean } | null>(null);

  useEffect(() => {
    onBusyChange?.(busy);
  }, [busy, onBusyChange]);

  useEffect(() => () => { if (previewUrl) URL.revokeObjectURL(previewUrl); }, [previewUrl]);

  const numW = Math.max(256, Number(imgWidth) || 4096);
  const numH = Math.max(256, Number(imgHeight) || 2896);
  const numTile = Math.max(128, Number(tileSize) || 1024);
  const parsedOverlap = Number(overlap);
  const numOverlap = Math.max(
    0,
    Math.min(0.6, overlap.trim() !== "" && Number.isFinite(parsedOverlap) ? parsedOverlap : 0.15),
  );
  const parsedConf = Number(routeConf);
  const confValue = Math.max(
    0,
    Math.min(1, routeConf.trim() !== "" && Number.isFinite(parsedConf) ? parsedConf : 0.72),
  );

  const previewTiles = useMemo(() => computePreviewTiles(numW, numH, numTile, numOverlap), [numW, numH, numTile, numOverlap]);
  const tiles: TileRect[] = useMemo(() => {
    if (tilePlan?.tiles?.length) {
      return tilePlan.tiles.map((t, i) => ({
        tile_id: t.tile_id || `tile-${i}`,
        x: Number(t.x) || 0,
        y: Number(t.y) || 0,
        width: Number(t.width) || numTile,
        height: Number(t.height) || numTile,
      }));
    }
    return previewTiles;
  }, [tilePlan, previewTiles, numTile]);

  const activeId = hoverId ?? selectedId ?? tiles[0]?.tile_id ?? null;
  const activeTile = useMemo(() => tiles.find((t) => t.tile_id === activeId) ?? null, [tiles, activeId]);
  const activeOverlap = useMemo(() => (activeTile ? tileOverlapPct(activeTile, tiles) : 0), [activeTile, tiles]);
  const gridLabel = useMemo(() => countGrid(tiles), [tiles]);

  const activePage = typeof selectedPageIdx === "number" ? (pages[selectedPageIdx] ?? null) : null;
  const displayedText = activePage ? String(activePage.text || "") : extracted;
  const displayedTags = useMemo(
    () => (activePage ? dedupeTags([activePage.tags]) : tags),
    [activePage, tags],
  );
  const lineCount = useMemo(
    () => (displayedText ? displayedText.split(/\r?\n/).length : 0),
    [displayedText],
  );
  const activeProvenance = useMemo(
    () =>
      activePage
        ? provenanceBadgeMeta(activePage.engine, activePage.escalated)
        : provenanceBadgeMeta(docEngine, docEscalated),
    [activePage, docEngine, docEscalated],
  );
  const activeQuality = activePage
    ? typeof activePage.quality === "number" && Number.isFinite(activePage.quality)
      ? activePage.quality
      : null
    : docQuality;

  const stepState = {
    input: fileName ? "done" : "current",
    ocr: busy ? "active" : extracted ? "done" : "idle",
    tags: tags.length > 0 ? "done" : extracted ? "ready" : "idle",
  } as const;

  async function processFile(file: File) {
    if (isReviewer || busy) return;
    setError("");
    setIndexed(false);
    setPreviewBroken(false);
    setFileName(file.name);
    setFileSize(file.size);
    const heic = /\.(heic|heif)$/i.test(file.name) || /image\/hei[cf]/i.test(file.type);
    const pdf = /\.pdf$/i.test(file.name) || file.type === "application/pdf";
    setIsHeic(heic);
    setIsPdf(pdf);
    setPages([]);
    setSelectedPageIdx("all");
    setDocEngine("");
    setDocQuality(null);
    setDocEscalated(false);
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    setPreviewUrl(heic || pdf ? null : URL.createObjectURL(file));

    setBusy(true);
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(new Error(pdf ? "Could not read PDF." : "Could not read image."));
        reader.onload = () => resolve(String(reader.result || ""));
        reader.readAsDataURL(file);
      });
      const base64 = dataUrl.includes(",") ? dataUrl.split(",")[1] : dataUrl;

      if (pdf) {
        const res = await runWorker(session.token, {
          worker: "ocr",
          action: "inspect_pdf",
          args: {
            pdf_b64: base64,
            filename: file.name,
            task,
            max_pages: 10,
            dpi: 200,
          },
        });
        const payload = (res.result ?? {}) as OcrDocumentResult;
        const pageList = Array.isArray(payload.pages) ? payload.pages : [];
        const combinedText =
          typeof payload.text === "string" && payload.text.trim()
            ? payload.text
            : pageList
                .map((p, idx) => {
                  const pNo = normalizePageNo(p, idx);
                  const body = String(p.text || "").trim();
                  return body ? `## Page ${pNo}\n\n${body}` : "";
                })
                .filter(Boolean)
                .join("\n\n---\n\n");
        const combinedTags = dedupeTags([
          payload.tags,
          ...pageList.map((p) => p.tags),
        ]);
        const anyEscalated =
          Boolean(payload.escalated) || pageList.some((p) => Boolean(p.escalated));
        const inferredEngine =
          typeof payload.engine === "string" && payload.engine.trim()
            ? payload.engine
            : pageList.length === 1 && typeof pageList[0].engine === "string"
              ? pageList[0].engine
              : "";
        setPages(pageList);
        setSelectedPageIdx("all");
        setExtracted(combinedText);
        setTags(combinedTags);
        setDocEngine(inferredEngine);
        setDocQuality(
          typeof payload.quality === "number" && Number.isFinite(payload.quality)
            ? payload.quality
            : null,
        );
        setDocEscalated(anyEscalated);
      } else {
        const res = await runWorker(session.token, {
          worker: "ocr",
          action: "extract_document",
          args: { image_b64: base64, task, model_id: "glm-ocr:q8_0" },
        });
        const payload = (res.result ?? {}) as OcrDocumentResult;
        setPages([]);
        setSelectedPageIdx("all");
        setExtracted(String(payload.text || ""));
        setTags(dedupeTags([payload.tags]));
        setDocEngine(typeof payload.engine === "string" ? payload.engine : "");
        setDocQuality(
          typeof payload.quality === "number" && Number.isFinite(payload.quality)
            ? payload.quality
            : null,
        );
        setDocEscalated(Boolean(payload.escalated));
      }
      setOutputView("preview");
    } catch (err) {
      setError(err instanceof Error ? err.message : "OCR extraction failed.");
    } finally {
      setBusy(false);
    }
  }

  function clearFile() {
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    setPreviewUrl(null);
    setPreviewBroken(false);
    setFileName("");
    setFileSize(0);
    setIsHeic(false);
    setIsPdf(false);
    setExtracted("");
    setTags([]);
    setDocEngine("");
    setDocQuality(null);
    setDocEscalated(false);
    setPages([]);
    setSelectedPageIdx("all");
    setIndexed(false);
  }

  async function copyOutput() {
    if (!displayedText) return;
    try {
      await navigator.clipboard.writeText(displayedText);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch { /* ignore */ }
  }

  async function indexIntoRag() {
    if (!extracted.trim() || isReviewer) return;
    setError("");
    try {
      await runWorker(session.token, {
        worker: "rag",
        action: "index_doc",
        args: { document_id: `ocr-${fileName || Date.now()}.md`, filename: `${fileName || "scan"} (OCR).md`, text: extracted, embed: true },
      });
      setIndexed(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to index OCR output.");
    }
  }

  async function planTiles() {
    if (isReviewer || busy) return;
    setError("");
    setBusy(true);
    try {
      const res = await runWorker(session.token, {
        worker: "ocr",
        action: "plan_pid_tiles",
        args: { image_width: numW, image_height: numH, tile_size: numTile, overlap_ratio: numOverlap },
      });
      const plan = (res.result ?? res) as typeof tilePlan;
      setTilePlan(plan);
      setSelectedId(plan?.tiles?.[0]?.tile_id ?? null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Tile planning failed.");
    } finally {
      setBusy(false);
    }
  }

  async function routePage() {
    if (isReviewer || busy) return;
    setError("");
    setBusy(true);
    try {
      const res = await runWorker(session.token, {
        worker: "ocr",
        action: "route_page",
        args: { has_selectable_text: routeSelectable, avg_confidence: confValue, has_complex_table: routeTable, threshold: 0.8 },
      });
      setRouteDecision((res.result ?? res) as typeof routeDecision);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Page routing failed.");
    } finally {
      setBusy(false);
    }
  }

  const boxW = 720;
  const boxH = 360;
  const padX = 52;
  const padTop = 30;
  const padBottom = 26;
  const scale = Math.min((boxW - padX * 2) / numW, (boxH - padTop - padBottom) / numH);
  const drawW = numW * scale;
  const drawH = numH * scale;
  const ox = (boxW - drawW) / 2;
  const oy = padTop + (boxH - padTop - padBottom - drawH) / 2;

  const isFastZone = confValue >= 0.8 && !routeTable && routeSelectable;

  return (
    <div className="animate-enter space-y-4">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5">
          <h1 className="text-[20px] font-semibold tracking-[-0.025em] text-[#09090b]">OCR Studio</h1>
          <span className="font-mono-data inline-flex items-center gap-1.5 rounded-md border border-[#e4e4e7] bg-[#f4f4f5] px-2 py-0.5 text-[11px] font-medium text-[#52525b]">
            <span className={`h-1.5 w-1.5 rounded-full ${busy ? "animate-soft-pulse bg-[#1d4ed8]" : "bg-[#166534]"}`} />
            glm-ocr:q8_0
          </span>
        </div>

        <nav aria-label="OCR views" className="inline-flex rounded-lg border border-[#e4e4e7] bg-[#f4f4f5] p-0.5">
          <button
            type="button"
            aria-selected={tab === "extract"}
            onClick={() => setTab("extract")}
            className={`btn-press inline-flex items-center gap-1.5 rounded-md px-3 py-1 text-[12px] font-medium ${
              tab === "extract"
                ? "bg-white text-[#09090b] shadow-[0_1px_2px_rgba(9,9,11,0.08)]"
                : "text-[#52525b] hover:text-[#09090b]"
            }`}
          >
            <ScanIcon className="h-3.5 w-3.5" />
            Extract
          </button>
          <button
            type="button"
            aria-selected={tab === "tiler"}
            onClick={() => setTab("tiler")}
            className={`btn-press inline-flex items-center gap-1.5 rounded-md px-3 py-1 text-[12px] font-medium ${
              tab === "tiler"
                ? "bg-white text-[#09090b] shadow-[0_1px_2px_rgba(9,9,11,0.08)]"
                : "text-[#52525b] hover:text-[#09090b]"
            }`}
          >
            <TableIcon className="h-3.5 w-3.5" />
            P&amp;ID Tiler
          </button>
        </nav>
      </header>

      {isReviewer && (
        <div className="rounded-md border border-[#fde68a] bg-[#fffbeb] px-3 py-2 text-[12px] text-[#92400e]">
          Read-only reviewer mode. Extraction and routing actions are disabled.
        </div>
      )}
      {error && (
        <div role="alert" className="rounded-md border border-[#fecaca] bg-[#fef2f2] px-3 py-2 text-[12px] text-[#991b1b]">
          {error}
        </div>
      )}

      {tab === "extract" ? (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-[310px_1fr] lg:items-start">
          {/* Left control rail */}
          <div className="surface-card space-y-3 p-3">
            {/* Compact 3-step pipeline indicator */}
            <div className="flex items-center justify-between rounded-md border border-[#e4e4e7] bg-[#fafafa] px-2.5 py-2">
              {([
                { label: "Input", state: stepState.input },
                { label: "GLM-OCR", state: stepState.ocr },
                { label: "Tags", state: stepState.tags },
              ] as const).map((step, idx) => (
                <div key={step.label} className="flex items-center gap-1.5">
                  {idx > 0 && <span aria-hidden="true" className="font-mono-data mr-0.5 text-[10px] text-[#a1a1aa]">→</span>}
                  <span
                    className={`flex h-4 w-4 items-center justify-center rounded-full border text-[9px] font-semibold ${
                      step.state === "done"
                        ? "border-[#166534] bg-[#166534] text-white"
                        : step.state === "active"
                          ? "animate-soft-pulse border-[#1d4ed8] bg-[#eff6ff] text-[#1d4ed8]"
                          : step.state === "current" || step.state === "ready"
                            ? "border-[#09090b] bg-white text-[#09090b]"
                            : "border-[#d4d4d8] bg-white text-[#a1a1aa]"
                    }`}
                  >
                    {step.state === "done" ? <CheckIcon className="h-2.5 w-2.5" /> : idx + 1}
                  </span>
                  <span
                    className={`text-[11px] font-medium ${
                      step.state === "idle" ? "text-[#a1a1aa]" : step.state === "active" ? "text-[#1d4ed8]" : "text-[#09090b]"
                    }`}
                  >
                    {step.label}
                  </span>
                </div>
              ))}
            </div>

            {/* Segmented task selector */}
            <div className="grid grid-cols-3 gap-0.5 rounded-md border border-[#e4e4e7] bg-[#f4f4f5] p-0.5">
              {OCR_TASKS.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setTask(t.id)}
                  className={`btn-press rounded px-2 py-1 text-[12px] font-medium ${
                    task === t.id
                      ? "bg-white text-[#09090b] shadow-[0_1px_2px_rgba(9,9,11,0.08)]"
                      : "text-[#52525b] hover:text-[#09090b]"
                  }`}
                >
                  {t.label}
                </button>
              ))}
            </div>

            {/* Precision dropzone */}
            <div
              onDragOver={(e) => { e.preventDefault(); if (!isReviewer) setDragging(true); }}
              onDragLeave={() => setDragging(false)}
              onDrop={(e: DragEvent<HTMLDivElement>) => {
                e.preventDefault();
                setDragging(false);
                const f = e.dataTransfer?.files?.[0];
                if (f) void processFile(f);
              }}
              className={`relative flex flex-col items-center justify-center gap-2.5 overflow-hidden rounded-md border border-dashed px-4 py-6 text-center transition-colors ${
                dragging
                  ? "border-[#1d4ed8] bg-[#eff6ff]"
                  : "border-[#d4d4d8] bg-[#fafafa] hover:border-[#a1a1aa]"
              }`}
            >
              {/* Subtle precision corner brackets */}
              <span aria-hidden="true" className="pointer-events-none absolute top-1.5 left-1.5 h-2.5 w-2.5 border-t border-l border-[#a1a1aa]" />
              <span aria-hidden="true" className="pointer-events-none absolute top-1.5 right-1.5 h-2.5 w-2.5 border-t border-r border-[#a1a1aa]" />
              <span aria-hidden="true" className="pointer-events-none absolute bottom-1.5 left-1.5 h-2.5 w-2.5 border-b border-l border-[#a1a1aa]" />
              <span aria-hidden="true" className="pointer-events-none absolute right-1.5 bottom-1.5 h-2.5 w-2.5 border-r border-b border-[#a1a1aa]" />

              <input
                ref={fileRef}
                type="file"
                accept="image/*,.heic,.heif,.pdf,application/pdf"
                aria-label="Upload image or PDF for OCR"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) { void processFile(f); e.target.value = ""; }
                }}
              />
              {previewUrl && !previewBroken ? (
                <div className="w-full overflow-hidden rounded border border-[#e4e4e7] bg-white p-1">
                  <img
                    src={previewUrl}
                    alt={fileName}
                    onError={() => setPreviewBroken(true)}
                    className="max-h-40 w-full rounded-xs object-contain"
                  />
                </div>
              ) : (
                <div className="flex h-9 w-9 items-center justify-center rounded-lg border border-[#e4e4e7] bg-white text-[#52525b] shadow-[0_1px_2px_rgba(9,9,11,0.04)]">
                  {busy ? <RefreshIcon className="h-4 w-4 animate-spin text-[#1d4ed8]" /> : <UploadIcon className="h-4 w-4" />}
                </div>
              )}
              <div className="space-y-0.5">
                <div className="text-[12.5px] font-medium text-[#09090b]">
                  {busy
                    ? "Extracting locally..."
                    : isPdf && fileName
                      ? "PDF staged"
                      : isHeic && fileName
                        ? "HEIC staged"
                        : "Drop image or PDF"}
                </div>
                <div className="font-mono-data text-[10.5px] text-[#71717a]">PNG · JPG · WebP · HEIC · PDF</div>
              </div>
              <button
                type="button"
                disabled={isReviewer || busy}
                onClick={() => fileRef.current?.click()}
                className="btn-press btn-primary px-3 py-1.5 text-[12px] font-medium"
              >
                {busy ? "Running..." : fileName ? "Replace" : "Choose file"}
              </button>
              {busy && (
                <div className="absolute right-0 bottom-0 left-0 h-0.5 overflow-hidden bg-[#dbeafe]">
                  <div className="animate-soft-pulse h-full w-full bg-[#1d4ed8]" />
                </div>
              )}
            </div>

            {fileName && (
              <div className="flex items-center justify-between gap-2 rounded-md border border-[#e4e4e7] bg-[#fafafa] px-2.5 py-2">
                <div className="flex min-w-0 items-center gap-2">
                  <span className={`h-2 w-2 shrink-0 rounded-full ${busy ? "animate-soft-pulse bg-[#1d4ed8]" : extracted ? "bg-[#166534]" : "bg-[#71717a]"}`} />
                  <div className="min-w-0">
                    <div className="truncate font-mono-data text-[11.5px] font-medium text-[#09090b]">{fileName}</div>
                    <div className="font-mono-data text-[10.5px] text-[#71717a]">
                      {formatBytes(fileSize)} · {task.replace(" Recognition:", "")}
                      {pages.length > 0 ? ` · ${pages.length} ${pages.length === 1 ? "page" : "pages"}` : ""}
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={clearFile}
                  aria-label="Clear file"
                  className="btn-press btn-ghost p-1 text-[#71717a] hover:text-[#09090b]"
                >
                  <CloseIcon className="h-3.5 w-3.5" />
                </button>
              </div>
            )}
          </div>

          {/* Right elevated output panel */}
          <div className="surface-elevated overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#e4e4e7] bg-[#fafafa] px-3.5 py-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[12px] font-semibold text-[#09090b]">Output</span>
                {displayedText && (
                  <span className="font-mono-data rounded border border-[#e4e4e7] bg-white px-1.5 py-0.5 text-[10.5px] text-[#52525b]">
                    {lineCount}L · {displayedText.length.toLocaleString()}ch
                  </span>
                )}
                {activeProvenance && (
                  <Badge tone={activeProvenance.tone} dot title={activeProvenance.title}>
                    {activeProvenance.label}
                  </Badge>
                )}
                {activeQuality !== null && (
                  <span className="font-mono-data rounded border border-[#e4e4e7] bg-white px-1.5 py-0.5 text-[10.5px] text-[#52525b]">
                    q {activeQuality.toFixed(2)}
                  </span>
                )}
              </div>
              {extracted && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <div className="inline-flex rounded-md border border-[#e4e4e7] bg-[#f4f4f5] p-0.5">
                    {(["preview", "raw"] as const).map((v) => (
                      <button
                        key={v}
                        type="button"
                        onClick={() => setOutputView(v)}
                        className={`btn-press rounded px-2 py-0.5 text-[11px] font-medium capitalize ${
                          outputView === v
                            ? v === "raw"
                              ? "bg-[#0f1115] text-[#f4f4f5]"
                              : "bg-white text-[#09090b] shadow-[0_1px_2px_rgba(9,9,11,0.08)]"
                            : "text-[#52525b] hover:text-[#09090b]"
                        }`}
                      >
                        {v}
                      </button>
                    ))}
                  </div>
                  <button
                    type="button"
                    onClick={() => void copyOutput()}
                    className="btn-press btn-secondary inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium"
                  >
                    {copied ? <CheckIcon className="h-3 w-3 text-[#166534]" /> : <CopyIcon className="h-3 w-3" />}
                    {copied ? "Copied" : "Copy"}
                  </button>
                  {indexed ? (
                    <Badge tone="green" dot>Indexed</Badge>
                  ) : (
                    <button
                      type="button"
                      disabled={isReviewer}
                      onClick={() => void indexIntoRag()}
                      className="btn-press btn-secondary px-2 py-1 text-[11px] font-medium"
                    >
                      Index into Knowledge Base
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      const scopeLabel = activePage
                        ? `"${fileName}" (Page ${normalizePageNo(activePage, Number(selectedPageIdx))})`
                        : `"${fileName}"`;
                      onAskWorkbench(`Review this OCR extraction from ${scopeLabel}:\n\n${displayedText}`);
                    }}
                    className="btn-press btn-primary px-2.5 py-1 text-[11px] font-medium"
                  >
                    Send to Workbench
                  </button>
                </div>
              )}
            </div>

            {extracted ? (
              <div className="divide-y divide-[#e4e4e7]">
                {pages.length > 1 && (
                  <div
                    role="tablist"
                    aria-label="Extracted PDF pages"
                    className="flex flex-wrap items-center gap-1.5 bg-[#fafafa] px-3.5 py-2"
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={selectedPageIdx === "all"}
                      onClick={() => setSelectedPageIdx("all")}
                      className={`btn-press inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-[11px] font-medium ${
                        selectedPageIdx === "all"
                          ? "border-[#09090b] bg-[#09090b] text-white"
                          : "border-[#e4e4e7] bg-white text-[#52525b] hover:text-[#09090b]"
                      }`}
                    >
                      <span>All pages ({pages.length})</span>
                      {tags.length > 0 && (
                        <span
                          className={`font-mono-data rounded px-1 py-[1px] text-[10px] ${
                            selectedPageIdx === "all"
                              ? "bg-white/20 text-white"
                              : "bg-[#f4f4f5] text-[#52525b]"
                          }`}
                        >
                          {tags.length}t
                        </span>
                      )}
                    </button>
                    {pages.map((p, idx) => {
                      const pNo = normalizePageNo(p, idx);
                      const pMeta = provenanceBadgeMeta(p.engine, p.escalated);
                      const pTagCount = Array.isArray(p.tags) ? dedupeTags([p.tags]).length : 0;
                      const isSelected = selectedPageIdx === idx;
                      return (
                        <button
                          key={`page-${pNo}-${idx}`}
                          type="button"
                          role="tab"
                          aria-selected={isSelected}
                          onClick={() => setSelectedPageIdx(idx)}
                          className={`btn-press inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-[11px] font-medium ${
                            isSelected
                              ? "border-[#09090b] bg-white text-[#09090b] shadow-[0_1px_2px_rgba(9,9,11,0.08)]"
                              : "border-[#e4e4e7] bg-[#fafafa] text-[#52525b] hover:bg-white hover:text-[#09090b]"
                          }`}
                        >
                          <span className="font-mono-data">Page {pNo}</span>
                          {pMeta && (
                            <Badge tone={pMeta.tone} dot title={pMeta.title}>
                              {pMeta.label}
                            </Badge>
                          )}
                          <span className="font-mono-data rounded bg-[#f4f4f5] px-1 py-[1px] text-[10px] text-[#71717a]">
                            {pTagCount}t
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}

                {displayedTags.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5 bg-[#fafafa] px-3.5 py-2">
                    <span className="font-mono-data text-[10.5px] font-medium uppercase tracking-wide text-[#71717a]">
                      {displayedTags.length} {displayedTags.length === 1 ? "tag" : "tags"}
                    </span>
                    {displayedTags.map((tag) => (
                      <button
                        key={tag}
                        type="button"
                        onClick={() => {
                          const scopeLabel = activePage
                            ? `"${fileName}" (Page ${normalizePageNo(activePage, Number(selectedPageIdx))})`
                            : `"${fileName}"`;
                          onAskWorkbench(`Inspect equipment tag "${tag}" in ${scopeLabel}:\n\n${displayedText}`);
                        }}
                        className="btn-press font-mono-data inline-flex items-center gap-1 rounded border border-[#bfdbfe] bg-[#eff6ff] px-1.5 py-0.5 text-[11px] font-medium text-[#1d4ed8] hover:border-[#1d4ed8] hover:bg-[#dbeafe]"
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-[#1d4ed8]" />
                        {tag}
                      </button>
                    ))}
                  </div>
                )}

                {outputView === "preview" ? (
                  <div className="min-h-[320px] p-4">
                    <MarkdownRenderer content={displayedText} />
                  </div>
                ) : (
                  <div className="surface-ide min-h-[320px] bg-[#0f1115] text-[#e4e4e7]">
                    <div className="flex items-center justify-between border-b border-[#27272a] bg-[#161920] px-3.5 py-1.5">
                      <span className="font-mono-data text-[10.5px] text-[#a1a1aa]">raw · markdown</span>
                      <span className="font-mono-data text-[10.5px] text-[#71717a]">{lineCount} lines</span>
                    </div>
                    <pre className="font-mono-data max-h-[520px] overflow-auto whitespace-pre-wrap break-words p-4 text-[12px] leading-relaxed text-[#e4e4e7]">
                      {displayedText}
                    </pre>
                  </div>
                )}
              </div>
            ) : (
              <div className="flex min-h-[296px] flex-col items-center justify-center gap-3 px-4 py-12 text-center">
                <div className="flex h-10 w-10 items-center justify-center rounded-lg border border-[#e4e4e7] bg-[#fafafa] text-[#71717a]">
                  <ScanIcon className="h-5 w-5" />
                </div>
                <div className="text-[13px] font-medium text-[#27272a]">
                  {busy ? "Extracting locally..." : "Awaiting document"}
                </div>
                <div className="font-mono-data flex items-center gap-1.5 text-[10.5px] text-[#71717a]">
                  <span className="kbd-key">Text</span>
                  <span className="kbd-key">Table</span>
                  <span className="kbd-key">Formula</span>
                </div>
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          <div className="surface-elevated overflow-hidden">
            {/* Compact 4-input dimension bar */}
            <div className="flex flex-wrap items-end gap-2.5 border-b border-[#e4e4e7] bg-[#fafafa] px-3.5 py-2.5">
              {[
                { label: "W", title: "Image width (px)", val: imgWidth, set: setImgWidth },
                { label: "H", title: "Image height (px)", val: imgHeight, set: setImgHeight },
                { label: "Tile", title: "Tile edge size (px)", val: tileSize, set: setTileSize },
                { label: "Overlap", title: "Overlap ratio (0–0.6)", val: overlap, set: setOverlap },
              ].map((f) => (
                <label key={f.label} title={f.title} className="space-y-1 text-[10.5px] font-semibold uppercase tracking-wide text-[#71717a]">
                  <span className="block">{f.label}</span>
                  <input
                    value={f.val}
                    onChange={(e) => { f.set(e.target.value); setTilePlan(null); }}
                    className="input-archival font-mono-data block w-22 px-2 py-1 text-[12px] font-medium text-[#09090b]"
                  />
                </label>
              ))}
              <button
                type="button"
                disabled={isReviewer || busy}
                onClick={() => void planTiles()}
                className="btn-press btn-primary inline-flex items-center gap-1.5 px-3 py-1.5 text-[12px] font-medium"
              >
                {busy && <RefreshIcon className="h-3.5 w-3.5 animate-spin" />}
                Plan Tiles
              </button>
              <div className="ml-auto flex items-center gap-2 pb-0.5">
                <span className="font-mono-data rounded border border-[#e4e4e7] bg-white px-2 py-0.5 text-[11px] text-[#52525b]">
                  {gridLabel} grid
                </span>
                <Badge tone={tilePlan ? "green" : "neutral"} dot>
                  {tilePlan ? `${tilePlan.count ?? tiles.length} verified` : `${tiles.length} preview`}
                </Badge>
              </div>
            </div>

            {/* Interactive SVG tile canvas on drafting grid + Dark Carbon HUD */}
            <div className="relative p-3">
              <div className="drafting-grid relative overflow-hidden rounded-md border border-[#e4e4e7]">
                <svg viewBox={`0 0 ${boxW} ${boxH}`} className="h-auto w-full select-none" role="img" aria-label="P&ID tile plan canvas">
                  {/* Sheet drop shadow */}
                  <rect x={ox + 3} y={oy + 3} width={drawW} height={drawH} fill="#09090b" fillOpacity={0.05} />
                  {/* Main sheet */}
                  <rect x={ox} y={oy} width={drawW} height={drawH} fill="#ffffff" stroke="#09090b" strokeWidth="1.2" />

                  {/* Top width dimension line */}
                  <g stroke="#71717a" strokeWidth="0.8">
                    <line x1={ox} y1={oy - 12} x2={ox + drawW} y2={oy - 12} />
                    <line x1={ox} y1={oy - 16} x2={ox} y2={oy - 8} />
                    <line x1={ox + drawW} y1={oy - 16} x2={ox + drawW} y2={oy - 8} />
                  </g>
                  <rect x={ox + drawW / 2 - 26} y={oy - 18} width={52} height={12} rx={2} fill="#fafafa" />
                  <text x={ox + drawW / 2} y={oy - 9} textAnchor="middle" fontSize="9.5" fontWeight="600" fontFamily="ui-monospace, monospace" fill="#27272a">
                    {numW} px
                  </text>

                  {/* Left height dimension line */}
                  <g stroke="#71717a" strokeWidth="0.8">
                    <line x1={ox - 12} y1={oy} x2={ox - 12} y2={oy + drawH} />
                    <line x1={ox - 16} y1={oy} x2={ox - 8} y2={oy} />
                    <line x1={ox - 16} y1={oy + drawH} x2={ox - 8} y2={oy + drawH} />
                  </g>
                  <text
                    x={ox - 20}
                    y={oy + drawH / 2}
                    textAnchor="middle"
                    fontSize="9.5"
                    fontWeight="600"
                    fontFamily="ui-monospace, monospace"
                    fill="#27272a"
                    transform={`rotate(-90 ${ox - 20} ${oy + drawH / 2})`}
                  >
                    {numH} px
                  </text>

                  {/* Tile rectangles (inactive first, active on top) */}
                  {tiles.map((t) => {
                    const active = t.tile_id === activeId;
                    if (active) return null;
                    const rx = ox + t.x * scale;
                    const ry = oy + t.y * scale;
                    const rw = t.width * scale;
                    const rh = t.height * scale;
                    const showLabel = rw > 42 && rh > 20;
                    const isEdgeBottom = ry + rh > oy + drawH - 18;
                    const ly = isEdgeBottom ? ry + rh - Math.min(11, rh / 2) : ry + rh / 2;
                    return (
                      <g
                        key={t.tile_id}
                        onMouseEnter={() => setHoverId(t.tile_id)}
                        onMouseLeave={() => setHoverId(null)}
                        onClick={() => setSelectedId(t.tile_id)}
                        className="cursor-pointer"
                      >
                        <rect
                          x={rx}
                          y={ry}
                          width={rw}
                          height={rh}
                          fill="#1d4ed8"
                          fillOpacity={0.04}
                          stroke="#1d4ed8"
                          strokeOpacity={0.42}
                          strokeWidth={0.85}
                        />
                        {showLabel && (
                          <g pointerEvents="none">
                            <rect
                              x={rx + rw / 2 - 20}
                              y={ly - 7}
                              width={40}
                              height={14}
                              rx={3}
                              fill="#ffffff"
                              fillOpacity={0.96}
                              stroke="#e4e4e7"
                              strokeWidth={0.6}
                            />
                            <text
                              x={rx + rw / 2}
                              y={ly + 3}
                              textAnchor="middle"
                              fontSize="8.5"
                              fontWeight="500"
                              fontFamily="ui-monospace, monospace"
                              fill="#1d4ed8"
                            >
                              {t.tile_id}
                            </text>
                          </g>
                        )}
                      </g>
                    );
                  })}

                  {/* Active tile rendered last so border & halo pill sit cleanly above neighbors */}
                  {activeTile && (() => {
                    const rx = ox + activeTile.x * scale;
                    const ry = oy + activeTile.y * scale;
                    const rw = activeTile.width * scale;
                    const rh = activeTile.height * scale;
                    const showLabel = rw > 34 && rh > 16;
                    const isEdgeBottom = ry + rh > oy + drawH - 18;
                    const ly = isEdgeBottom ? ry + rh - Math.min(11, rh / 2) : ry + rh / 2;
                    return (
                      <g
                        onMouseEnter={() => setHoverId(activeTile.tile_id)}
                        onMouseLeave={() => setHoverId(null)}
                        onClick={() => setSelectedId(activeTile.tile_id)}
                        className="cursor-pointer"
                      >
                        <rect
                          x={rx}
                          y={ry}
                          width={rw}
                          height={rh}
                          fill="#1d4ed8"
                          fillOpacity={0.14}
                          stroke="#0f1115"
                          strokeWidth={1.6}
                        />
                        {/* Corner tick marks on selected tile */}
                        <path
                          d={`M${rx} ${ry + 6}V${ry}h6 M${rx + rw - 6} ${ry}h6v6 M${rx} ${ry + rh - 6}v6h6 M${rx + rw - 6} ${ry + rh}h6v-6`}
                          fill="none"
                          stroke="#1d4ed8"
                          strokeWidth={2}
                        />
                        {showLabel && (
                          <g pointerEvents="none">
                            <rect
                              x={rx + rw / 2 - 22}
                              y={ly - 7.5}
                              width={44}
                              height={15}
                              rx={3}
                              fill="#0f1115"
                              fillOpacity={0.96}
                            />
                            <text
                              x={rx + rw / 2}
                              y={ly + 3}
                              textAnchor="middle"
                              fontSize="8.5"
                              fontWeight="600"
                              fontFamily="ui-monospace, monospace"
                              fill="#f4f4f5"
                            >
                              {activeTile.tile_id}
                            </text>
                          </g>
                        )}
                      </g>
                    );
                  })()}
                </svg>

                {/* Dark Carbon docked coordinate HUD strip (never overlaps edge tiles) */}
                {activeTile && (
                  <div className="surface-ide font-mono-data flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-t border-[#252a34] bg-[#0f1115] px-3.5 py-2 text-[11px] text-[#e4e4e7]">
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                      <span className="inline-flex items-center gap-1.5 font-semibold text-white">
                        <span className="h-1.5 w-1.5 rounded-full bg-[#38bdf8]" />
                        {activeTile.tile_id}
                      </span>
                      <span className="text-[#52525b]">|</span>
                      <span>
                        <span className="text-[#71717a]">xy </span>
                        {activeTile.x}, {activeTile.y}
                      </span>
                      <span className="text-[#52525b]">|</span>
                      <span>
                        <span className="text-[#71717a]">dim </span>
                        {activeTile.width}×{activeTile.height}
                      </span>
                      <span className="text-[#52525b]">|</span>
                      <span className={activeOverlap > 0 ? "text-[#86efac]" : "text-[#a1a1aa]"}>
                        <span className="text-[#71717a]">ovlp </span>
                        {activeOverlap.toFixed(1)}%
                      </span>
                    </div>
                    <span className="text-[10px] text-[#71717a]">hover or click tile to inspect</span>
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Inline Page Router panel */}
          <div className="surface-card space-y-3 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <span className="text-[12.5px] font-semibold text-[#09090b]">Page Router</span>
                <span className="font-mono-data rounded border border-[#e4e4e7] bg-[#f4f4f5] px-1.5 py-0.5 text-[10.5px] text-[#52525b]">
                  threshold 0.80
                </span>
              </div>
              <div className="flex items-center gap-2">
                <Badge tone={isFastZone ? "green" : "yellow"} dot>
                  {isFastZone ? "Fast Path" : "VLM Escalation"}
                </Badge>
                {routeDecision && (
                  <Badge tone={routeDecision.escalate_vlm ? "blue" : "green"} dot>
                    {routeDecision.engine || "ocr"}{routeDecision.escalate_vlm ? " · VLM" : ""}
                  </Badge>
                )}
              </div>
            </div>

            {/* Multi-band confidence meter + pixel-aligned slider directly beneath */}
            <div className="space-y-1.5">
              <div className="relative h-5 w-full overflow-hidden rounded-md border border-[#e4e4e7]">
                {/* Amber / VLM zone (0 - 80%) */}
                <div
                  className="absolute inset-y-0 left-0 flex items-center pl-2.5 text-[10px] font-semibold uppercase tracking-wide text-[#92400e]"
                  style={{ width: "80%", backgroundColor: "#fffbeb" }}
                >
                  VLM Zone
                </div>
                {/* Green / Fast zone (80 - 100%) */}
                <div
                  className="absolute inset-y-0 right-0 flex items-center justify-end pr-2.5 text-[10px] font-semibold uppercase tracking-wide text-[#166534]"
                  style={{ width: "20%", backgroundColor: "#f0fdf4" }}
                >
                  Fast
                </div>
                {/* Active fill overlay */}
                <div
                  className="pointer-events-none absolute inset-y-0 left-0 transition-all duration-150"
                  style={{
                    width: `${confValue * 100}%`,
                    backgroundColor: confValue >= 0.8 ? "rgba(22, 101, 52, 0.22)" : "rgba(180, 83, 9, 0.18)",
                  }}
                />
                {/* Crisp 0.80 threshold tick */}
                <div
                  aria-hidden="true"
                  className="absolute inset-y-0 z-10 w-0.5 bg-[#09090b]"
                  style={{ left: "80%" }}
                  title="Threshold 0.80"
                />
                {/* Live marker line */}
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-y-0 z-10 w-0.5"
                  style={{
                    left: `${confValue * 100}%`,
                    backgroundColor: confValue >= 0.8 ? "#166534" : "#b45309",
                  }}
                />
              </div>

              {/* Pixel-aligned full-width slider */}
              <input
                type="range"
                min="0"
                max="1"
                step="0.01"
                value={confValue}
                onChange={(e) => setRouteConf(Number(e.target.value).toFixed(2))}
                aria-label="OCR confidence slider"
                className="m-0 block w-full"
              />

              <div className="font-mono-data relative h-3.5 text-[10px] text-[#71717a]">
                <span className="absolute left-0">0.00</span>
                <span className="absolute -translate-x-1/2 font-semibold text-[#09090b]" style={{ left: "80%" }}>0.80</span>
                <span className="absolute right-0">1.00</span>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 pt-0.5">
              <label className="inline-flex items-center gap-1.5 text-[11px] font-medium text-[#52525b]">
                <span>Conf</span>
                <input
                  type="number"
                  min="0"
                  max="1"
                  step="0.01"
                  value={routeConf}
                  onChange={(e) => setRouteConf(e.target.value)}
                  aria-label="OCR confidence value"
                  className="input-archival font-mono-data w-18 px-2 py-1 text-center text-[12px]"
                />
              </label>

              <button
                type="button"
                role="switch"
                aria-checked={routeSelectable}
                onClick={() => setRouteSelectable((v) => !v)}
                className={`btn-press inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-[11.5px] font-medium ${
                  routeSelectable
                    ? "border-[#09090b] bg-[#09090b] text-white"
                    : "border-[#e4e4e7] bg-[#fafafa] text-[#52525b] hover:text-[#09090b]"
                }`}
              >
                <span className={`h-1.5 w-1.5 rounded-full ${routeSelectable ? "bg-[#86efac]" : "bg-[#a1a1aa]"}`} />
                Selectable text
              </button>

              <button
                type="button"
                role="switch"
                aria-checked={routeTable}
                onClick={() => setRouteTable((v) => !v)}
                className={`btn-press inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-[11.5px] font-medium ${
                  routeTable
                    ? "border-[#09090b] bg-[#09090b] text-white"
                    : "border-[#e4e4e7] bg-[#fafafa] text-[#52525b] hover:text-[#09090b]"
                }`}
              >
                <span className={`h-1.5 w-1.5 rounded-full ${routeTable ? "bg-[#fcd34d]" : "bg-[#a1a1aa]"}`} />
                Complex table
              </button>

              <button
                type="button"
                disabled={isReviewer || busy}
                onClick={() => void routePage()}
                className="btn-press btn-primary ml-auto px-3.5 py-1.5 text-[12px] font-medium"
              >
                Route
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
