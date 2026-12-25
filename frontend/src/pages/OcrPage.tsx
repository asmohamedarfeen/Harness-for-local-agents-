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

  const [task, setTask] = useState(OCR_TASKS[0].id);
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [fileName, setFileName] = useState("");
  const [extracted, setExtracted] = useState("");
  const [tags, setTags] = useState<string[]>([]);
  const [indexed, setIndexed] = useState(false);
  const [error, setError] = useState("");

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

  return (
    <div className="space-y-10">
      <header className="animate-enter space-y-2">
        <h1 className="font-editorial text-[34px] text-[#111111]">
          OCR &amp; P&amp;ID Studio
        </h1>
        <p className="text-[14px] text-[#787774]">
          Extract structured Markdown, tables, LaTeX formulas, and equipment
          tags locally using <span className="font-mono-data">glm-ocr:q8_0</span>.
        </p>
      </header>

      {error && (
        <div
          role="alert"
          className="rounded-lg border border-[#f4d4d4] bg-[#fdebeb] px-4 py-3 text-[13px] text-[#9f2f2d]"
        >
          {error}
        </div>
      )}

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
    </div>
  );
}
