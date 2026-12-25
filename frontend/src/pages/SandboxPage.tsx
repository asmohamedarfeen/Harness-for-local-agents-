import { useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { Badge } from "../components/Badge";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CopyIcon,
  DownloadIcon,
  FileTextIcon,
  PresentationIcon,
  ShieldIcon,
  TableIcon,
  TerminalIcon,
} from "../components/Icons";
import { downloadArtifact, runWorker } from "../services/api";
import type { Session, WorkerResponse } from "../types/api";

interface SandboxPageProps {
  session: Session;
}

type StudioTab = "sandbox" | "docx" | "xlsx" | "pptx";

const DEFAULT_CODE = `# Isolated local Python calculation (--network none)
pressure_bar = 14.5
safety_factor = 1.35
design_pressure = pressure_bar * safety_factor
print(f"Design pressure: {design_pressure:.2f} bar")`;

const CODE_PRESETS = [
  {
    id: "asme",
    label: "ASME Pressure",
    code: DEFAULT_CODE,
  },
  {
    id: "lmtd",
    label: "Heat Exchanger LMTD",
    code: `import math

# Counter-flow shell & tube heat exchanger
t_hot_in, t_hot_out = 180.0, 110.0
t_cold_in, t_cold_out = 40.0, 95.0

dt1 = t_hot_in - t_cold_out
dt2 = t_hot_out - t_cold_in
lmtd = (dt1 - dt2) / math.log(dt1 / dt2)
print(f"dT1={dt1:.1f} C, dT2={dt2:.1f} C")
print(f"LMTD = {lmtd:.2f} C")`,
  },
  {
    id: "psv",
    label: "Safety Valve Check",
    code: `# PSV-401 set pressure verification against MAWP
mawp_bar = 16.5
operating_bar = 14.2
psv_set_bar = 16.5

margin_pct = ((psv_set_bar - operating_bar) / psv_set_bar) * 100.0
compliant = psv_set_bar <= mawp_bar and margin_pct >= 10.0
print(f"Overpressure margin: {margin_pct:.1f}%")
print(f"API-520 check: {'PASS' if compliant else 'REVIEW'}")`,
  },
];

const DEFAULT_CSV_ROWS = `Parameter,Value,Unit
Operating Pressure,14.5,bar
Safety Factor,1.35,x
Shell Temp,340,C
Design Pressure,,bar`;

function relArtifactPath(fullPath: string): string {
  return fullPath.replace(/^artifacts\//, "");
}

function colIndexToLetter(index: number): string {
  let n = index;
  let out = "";
  while (n >= 0) {
    out = String.fromCharCode(65 + (n % 26)) + out;
    n = Math.floor(n / 26) - 1;
  }
  return out;
}

function parseCellRef(ref: string): { col: number; row: number } | null {
  const match = /^\s*([A-Za-z]+)(\d+)\s*$/.exec(ref);
  if (!match) return null;
  const letters = match[1].toUpperCase();
  let col = 0;
  for (let i = 0; i < letters.length; i++) {
    col = col * 26 + (letters.charCodeAt(i) - 64);
  }
  return { col: col - 1, row: Math.max(0, Number(match[2]) - 1) };
}

export function SandboxPage({ session }: SandboxPageProps) {
  const isReviewer = session.role === "reviewer";
  const gutterRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<HTMLTextAreaElement>(null);

  const [tab, setTab] = useState<StudioTab>("sandbox");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [showRawJson, setShowRawJson] = useState(false);

  // Sandbox
  const [code, setCode] = useState(DEFAULT_CODE);
  const [sandboxResult, setSandboxResult] = useState<WorkerResponse | null>(null);
  const [workbookCheck, setWorkbookCheck] = useState<Record<string, unknown> | null>(null);

  // DOCX
  const [docTitle, setDocTitle] = useState("Inspection Approval Note");
  const [docSummary, setDocSummary] = useState(
    "Routine ultrasonic thickness inspection completed on Unit-04 heat exchanger.",
  );
  const [docFindings, setDocFindings] = useState(
    "Shell thickness within ASME tolerance\nNo pitting detected on nozzle N2\nNext inspection recommended in 12 months",
  );
  const [docRecommendation, setDocRecommendation] = useState(
    "Approve continued operation at rated pressure.",
  );

  // XLSX
  const [sheetName, setSheetName] = useState("Design_Calc");
  const [csvRows, setCsvRows] = useState(DEFAULT_CSV_ROWS);
  const [formulaCell, setFormulaCell] = useState("B5");
  const [formulaExpr, setFormulaExpr] = useState("=B2*B3");

  // PPTX
  const [deckTitle, setDeckTitle] = useState("Unit-04 Readiness Briefing");
  const [deckSubtitle, setDeckSubtitle] = useState("Sovereign Local AI Summary");
  const [deckBullets, setDeckBullets] = useState(
    "Zero external network calls across all inspections\nPSV-401 set pressure verified at 16.5 bar(g)\nRecommended continued operation with 12-month review",
  );

  const [deliverableResult, setDeliverableResult] =
    useState<WorkerResponse | null>(null);

  const lineCount = useMemo(() => Math.max(10, code.split("\n").length), [code]);

  const parsedDocFindings = useMemo(
    () =>
      docFindings
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean),
    [docFindings],
  );

  const parsedDeckBullets = useMemo(
    () =>
      deckBullets
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean),
    [deckBullets],
  );

  const sheetPreview = useMemo(() => {
    const rawRows = csvRows
      .split(/\r?\n/)
      .filter((r) => r.trim().length > 0)
      .map((line) => line.split(",").map((c) => c.trim()));
    const targetRef = parseCellRef(formulaCell);
    const maxCols = Math.max(
      3,
      ...rawRows.map((r) => r.length),
      targetRef ? targetRef.col + 1 : 0,
    );
    const maxRows = Math.max(
      rawRows.length,
      targetRef ? targetRef.row + 1 : 0,
      4,
    );
    return {
      rows: rawRows,
      cols: Math.min(8, maxCols),
      rowCount: Math.min(20, maxRows),
      targetRef,
    };
  }, [csvRows, formulaCell]);

  async function copyText(text: string, key: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(null), 1500);
    } catch {
      // ignore clipboard errors
    }
  }

  function handleEditorKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key !== "Tab" || isReviewer) return;
    e.preventDefault();
    const target = e.currentTarget;
    const start = target.selectionStart;
    const end = target.selectionEnd;
    const next = `${code.slice(0, start)}  ${code.slice(end)}`;
    setCode(next);
    window.requestAnimationFrame(() => {
      if (editorRef.current) {
        editorRef.current.selectionStart = start + 2;
        editorRef.current.selectionEnd = start + 2;
      }
    });
  }

  async function handleSandboxAction(action: "check_safety" | "run_calc" | "docker_cmd") {
    if (isReviewer || busy || (action !== "docker_cmd" && !code.trim())) return;
    setError("");
    setBusy(true);
    try {
      const res = await runWorker(session.token, {
        worker: "sandbox",
        action,
        args:
          action === "docker_cmd"
            ? { script_path: "script.py", memory_mb: 2048, cpus: 2.0, pids_limit: 128 }
            : { code, timeout_s: 10 },
      });
      setSandboxResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Sandbox execution failed.");
    } finally {
      setBusy(false);
    }
  }

  async function handleVerifyWorkbook(path: string) {
    if (isReviewer || busy) return;
    setError("");
    setBusy(true);
    try {
      const res = await runWorker(session.token, {
        worker: "deliverables",
        action: "verify_workbook",
        args: { path },
      });
      setWorkbookCheck((res.result ?? res) as Record<string, unknown>);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Workbook verification failed.");
    } finally {
      setBusy(false);
    }
  }

  async function handleCreateDocx(e: FormEvent) {
    e.preventDefault();
    if (isReviewer || busy) return;
    setError("");
    setWorkbookCheck(null);
    setBusy(true);
    try {
      const stamp = Date.now();
      const res = await runWorker(session.token, {
        worker: "deliverables",
        action: "create_approval_note",
        args: {
          output_path: `artifacts/approval-note-${stamp}.docx`,
          title: docTitle.trim() || "Approval Note",
          summary: docSummary.trim(),
          findings: parsedDocFindings.map((line, idx) => ({
            title: `Finding ${idx + 1}`,
            detail: line,
          })),
          recommendation: docRecommendation.trim(),
        },
      });
      setDeliverableResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to generate .docx.");
    } finally {
      setBusy(false);
    }
  }

  async function handleCreateXlsx(e: FormEvent) {
    e.preventDefault();
    if (isReviewer || busy) return;
    setError("");
    setWorkbookCheck(null);
    setBusy(true);
    try {
      const stamp = Date.now();
      const rows = csvRows
        .split(/\r?\n/)
        .map((r) => r.trim())
        .filter(Boolean)
        .map((line) =>
          line.split(",").map((cell) => {
            const v = cell.trim();
            const n = Number(v);
            return v !== "" && !Number.isNaN(n) ? n : v;
          }),
        );
      const formulas: Record<string, string> = {};
      if (formulaCell.trim() && formulaExpr.trim()) {
        formulas[formulaCell.trim()] = formulaExpr.trim();
      }
      const res = await runWorker(session.token, {
        worker: "deliverables",
        action: "create_workbook",
        args: {
          output_path: `artifacts/workbook-${stamp}.xlsx`,
          sheet_name: sheetName.trim() || "Sheet1",
          rows,
          formulas,
        },
      });
      setDeliverableResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to generate .xlsx.");
    } finally {
      setBusy(false);
    }
  }

  async function handleCreatePptx(e: FormEvent) {
    e.preventDefault();
    if (isReviewer || busy) return;
    setError("");
    setWorkbookCheck(null);
    setBusy(true);
    try {
      const stamp = Date.now();
      const res = await runWorker(session.token, {
        worker: "deliverables",
        action: "create_board_deck",
        args: {
          output_path: `artifacts/board-deck-${stamp}.pptx`,
          title: deckTitle.trim() || "Executive Briefing",
          subtitle: deckSubtitle.trim(),
          slides: [
            { title: "Executive Summary", bullets: parsedDeckBullets },
            {
              title: "Recommendation & Next Steps",
              bullets: [
                "Maintain zero-egress on-premise AI workflow",
                "Archive sealed deliverable with SHA-256 checksum",
              ],
            },
          ],
        },
      });
      setDeliverableResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to generate .pptx.");
    } finally {
      setBusy(false);
    }
  }

  const tabs: Array<{ id: StudioTab; label: string; icon: typeof TerminalIcon }> = [
    { id: "sandbox", label: "Python Sandbox", icon: TerminalIcon },
    { id: "docx", label: "Word (.docx)", icon: FileTextIcon },
    { id: "xlsx", label: "Excel (.xlsx)", icon: TableIcon },
    { id: "pptx", label: "Board Deck (.pptx)", icon: PresentationIcon },
  ];

  const artifactPath =
    typeof deliverableResult?.artifact_path === "string"
      ? deliverableResult.artifact_path
      : typeof deliverableResult?.artifact?.path === "string"
        ? deliverableResult.artifact.path
        : null;

  const artifactSha =
    typeof deliverableResult?.sha256 === "string"
      ? deliverableResult.sha256
      : typeof deliverableResult?.artifact?.sha256 === "string"
        ? deliverableResult.artifact.sha256
        : null;

  const sandboxPayload = sandboxResult
    ? ((sandboxResult.result ?? sandboxResult) as {
        ok?: boolean;
        safe?: boolean;
        stdout?: string;
        stderr?: string;
        exit_code?: number;
        duration_ms?: number;
        violations?: string[];
        command?: string[];
      })
    : null;

  const sandboxOutputText = sandboxPayload
    ? Array.isArray(sandboxPayload.command)
      ? sandboxPayload.command.join(" ")
      : [sandboxPayload.stdout, sandboxPayload.stderr].filter(Boolean).join("\n")
    : "";

  return (
    <div className="space-y-8">
      <header className="animate-enter space-y-5">
        <div className="space-y-2">
          <h1 className="font-editorial text-[34px] leading-tight text-[#141310]">
            Sandbox &amp; Deliverables
          </h1>
          <p className="max-w-2xl text-[14px] text-[#5c5950]">
            Isolated Python execution and SHA-256 sealed Word, Excel, and
            PowerPoint generation with live document previews.
          </p>
        </div>

        <nav
          aria-label="Sandbox and deliverables tabs"
          className="flex flex-wrap items-center gap-6 border-b border-[#e4e1d8]"
        >
          {tabs.map((t) => {
            const Icon = t.icon;
            const active = tab === t.id;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => {
                  setTab(t.id);
                  setError("");
                }}
                className={`tab-underline inline-flex items-center gap-2 border-b-2 pb-3 text-[13px] font-medium transition-colors ${
                  active
                    ? "border-[#141310] text-[#141310]"
                    : "border-transparent text-[#5c5950] hover:text-[#141310]"
                }`}
              >
                <Icon className="h-4 w-4" />
                {t.label}
              </button>
            );
          })}
        </nav>
      </header>

      {isReviewer && (
        <div className="rounded-lg border border-[#e8d7a6] bg-[#f8f0da] px-4 py-3 text-[13px] text-[#7a5200]">
          Reviewer role is read-only — code execution and deliverable generation
          are disabled.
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

      {/* TAB 1: PYTHON SANDBOX */}
      {tab === "sandbox" && (
        <section className="animate-enter stagger-1 space-y-4">
          {/* Quick presets */}
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[12px] font-medium text-[#5c5950]">
              Engineering presets:
            </span>
            {CODE_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                disabled={isReviewer}
                onClick={() => setCode(preset.code)}
                className="btn-press rounded-full border border-[#e4e1d8] bg-white px-3 py-1 text-[12px] font-medium text-[#2d2b26] hover:border-[#cfcbc0] hover:bg-[#f2f0ea] disabled:opacity-50"
              >
                {preset.label}
              </button>
            ))}
          </div>

          <div className="grid grid-cols-1 gap-6 lg:grid-cols-[1.25fr_1fr] lg:items-start">
            {/* Line-numbered code editor */}
            <div className="surface-card overflow-hidden">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#e4e1d8] bg-[#f2f0ea] px-4 py-2.5">
                <div className="flex items-center gap-2">
                  <Badge tone="green">Isolated · No Network</Badge>
                  <span className="font-mono-data text-[11px] text-[#5c5950]">
                    python3 -I
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    disabled={isReviewer || busy}
                    onClick={() => void handleSandboxAction("docker_cmd")}
                    className="btn-press btn-secondary px-2.5 py-1 text-[11.5px] font-medium"
                  >
                    Docker Cmd
                  </button>
                  <button
                    type="button"
                    disabled={isReviewer || busy}
                    onClick={() => void handleSandboxAction("check_safety")}
                    className="btn-press btn-secondary px-2.5 py-1 text-[11.5px] font-medium"
                  >
                    Check Safety
                  </button>
                  <button
                    type="button"
                    disabled={isReviewer || busy}
                    onClick={() => void handleSandboxAction("run_calc")}
                    className="btn-press btn-primary px-3 py-1 text-[11.5px] font-medium"
                  >
                    {busy ? "Running..." : "Run Calc"}
                  </button>
                </div>
              </div>

              <div className="flex bg-white">
                {/* Synced line-number gutter */}
                <div
                  ref={gutterRef}
                  aria-hidden="true"
                  className="font-mono-data select-none overflow-hidden border-r border-[#e4e1d8] bg-[#f2f0ea] px-3 py-4 text-right text-[12.5px] leading-[1.65] tabular-nums text-[#6f6b61]"
                  style={{ minWidth: "3rem", maxHeight: "340px" }}
                >
                  {Array.from({ length: lineCount }, (_, idx) => (
                    <div key={idx}>{idx + 1}</div>
                  ))}
                </div>

                <textarea
                  ref={editorRef}
                  spellCheck={false}
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                  onKeyDown={handleEditorKeyDown}
                  onScroll={(e) => {
                    if (gutterRef.current) {
                      gutterRef.current.scrollTop = e.currentTarget.scrollTop;
                    }
                  }}
                  disabled={isReviewer}
                  aria-label="Python sandbox code editor"
                  className="font-mono-data w-full resize-none bg-white px-4 py-4 text-[12.5px] leading-[1.65] text-[#141310] outline-none disabled:bg-[#f8f7f3]"
                  style={{ height: "340px" }}
                />
              </div>

              <div className="flex items-center justify-between border-t border-[#e4e1d8] bg-[#f8f7f3] px-4 py-1.5 text-[11px] text-[#6f6b61]">
                <span>Tab inserts 2 spaces</span>
                <span className="font-mono-data tabular-nums">
                  {code.split("\n").length} lines · {code.length} chars
                </span>
              </div>
            </div>

            {/* Archival Inset Output Console */}
            <div className="surface-inset overflow-hidden rounded-xl border border-[#e4e1d8] bg-[#f2f0ea]">
              <div className="flex items-center justify-between gap-2 border-b border-[#e4e1d8] px-4 py-2.5">
                <div className="flex items-center gap-2">
                  <TerminalIcon className="h-3.5 w-3.5 text-[#5c5950]" />
                  <span className="text-[12px] font-semibold text-[#141310]">
                    Output Console
                  </span>
                </div>
                {sandboxOutputText && (
                  <button
                    type="button"
                    onClick={() => void copyText(sandboxOutputText, "console")}
                    className="btn-press btn-ghost inline-flex items-center gap-1 px-2 py-0.5 text-[11px] text-[#5c5950] hover:text-[#141310]"
                  >
                    {copiedKey === "console" ? (
                      <>
                        <CheckIcon className="h-3 w-3 text-[#23533a]" />
                        <span className="text-[#23533a]">Copied</span>
                      </>
                    ) : (
                      <>
                        <CopyIcon className="h-3 w-3" />
                        Copy
                      </>
                    )}
                  </button>
                )}
              </div>

              <div className="min-h-[340px] space-y-4 p-5">
                {sandboxPayload ? (
                  <>
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge
                        tone={
                          sandboxPayload.ok === true ||
                          sandboxPayload.safe === true ||
                          Array.isArray(sandboxPayload.command)
                            ? "green"
                            : "red"
                        }
                      >
                        {Array.isArray(sandboxPayload.command)
                          ? "Docker Isolation Command"
                          : sandboxPayload.safe !== undefined
                            ? sandboxPayload.safe
                              ? "Safe"
                              : "Unsafe"
                            : sandboxPayload.ok
                              ? "Executed"
                              : "Failed"}
                      </Badge>
                      {typeof sandboxPayload.exit_code === "number" && (
                        <Badge tone="neutral">exit {sandboxPayload.exit_code}</Badge>
                      )}
                      {typeof sandboxPayload.duration_ms === "number" && (
                        <span className="font-mono-data text-[11px] tabular-nums text-[#5c5950]">
                          {sandboxPayload.duration_ms.toFixed(1)} ms
                        </span>
                      )}
                    </div>

                    {Array.isArray(sandboxPayload.command) && (
                      <pre className="font-mono-data overflow-x-auto whitespace-pre-wrap break-all rounded-lg border border-[#e4e1d8] bg-white p-4 text-[12px] leading-relaxed text-[#141310]">
                        {sandboxPayload.command.join(" ")}
                      </pre>
                    )}

                    {typeof sandboxPayload.stdout === "string" &&
                      sandboxPayload.stdout.length > 0 && (
                        <div className="space-y-1.5">
                          <div className="text-[11px] font-medium text-[#5c5950]">
                            stdout
                          </div>
                          <pre className="font-mono-data overflow-x-auto rounded-lg border border-[#e4e1d8] bg-white p-4 text-[12.5px] leading-relaxed text-[#141310]">
                            {sandboxPayload.stdout}
                          </pre>
                        </div>
                      )}

                    {typeof sandboxPayload.stderr === "string" &&
                      sandboxPayload.stderr.length > 0 && (
                        <div className="space-y-1.5">
                          <div className="text-[11px] font-medium text-[#8c2624]">
                            stderr
                          </div>
                          <pre className="font-mono-data overflow-x-auto rounded-lg border border-[#ebc8c7] bg-[#f9e7e7] p-4 text-[12px] leading-relaxed text-[#8c2624]">
                            {sandboxPayload.stderr}
                          </pre>
                        </div>
                      )}

                    {Array.isArray(sandboxPayload.violations) &&
                      sandboxPayload.violations.length > 0 && (
                        <ul className="space-y-1 rounded-lg border border-[#ebc8c7] bg-[#f9e7e7] p-3.5 text-[12px] text-[#8c2624]">
                          {sandboxPayload.violations.map((v, i) => (
                            <li key={i}>• {v}</li>
                          ))}
                        </ul>
                      )}
                  </>
                ) : (
                  <div className="flex h-[280px] flex-col items-center justify-center gap-3 text-center">
                    <ShieldIcon className="h-6 w-6 text-[#6f6b61]" />
                    <div className="space-y-1">
                      <div className="text-[13.5px] font-medium text-[#141310]">
                        No execution yet
                      </div>
                      <p className="max-w-xs text-[12px] text-[#5c5950]">
                        Run a safety scan, execute the calculation locally with{" "}
                        <span className="font-mono-data whitespace-nowrap">--network none</span>,
                        or inspect the Docker isolation command.
                      </p>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        </section>
      )}

      {/* TAB 2: WORD (.DOCX) SPLIT-PANE + LIVE PAPER MOCKUP */}
      {tab === "docx" && (
        <section className="animate-enter stagger-1 grid grid-cols-1 gap-6 lg:grid-cols-2 lg:items-start">
          <form
            onSubmit={(e) => void handleCreateDocx(e)}
            className="surface-card space-y-5 p-6"
          >
            <h2 className="text-[13px] font-semibold text-[#141310]">
              Approval Note Parameters
            </h2>
            <label className="block space-y-1.5 text-[12px] font-medium text-[#5c5950]">
              <span>Document title</span>
              <input
                value={docTitle}
                onChange={(e) => setDocTitle(e.target.value)}
                placeholder="Title"
                className="input-archival w-full px-3 py-2 text-[13.5px]"
              />
            </label>
            <label className="block space-y-1.5 text-[12px] font-medium text-[#5c5950]">
              <span>Executive summary</span>
              <textarea
                rows={3}
                value={docSummary}
                onChange={(e) => setDocSummary(e.target.value)}
                placeholder="Executive summary"
                className="input-archival w-full px-3 py-2 text-[13.5px]"
              />
            </label>
            <label className="block space-y-1.5 text-[12px] font-medium text-[#5c5950]">
              <span>Key findings (one per line)</span>
              <textarea
                rows={4}
                value={docFindings}
                onChange={(e) => setDocFindings(e.target.value)}
                placeholder="Key findings (one per line)"
                className="input-archival w-full px-3 py-2 text-[13.5px]"
              />
            </label>
            <label className="block space-y-1.5 text-[12px] font-medium text-[#5c5950]">
              <span>Recommendation</span>
              <input
                value={docRecommendation}
                onChange={(e) => setDocRecommendation(e.target.value)}
                placeholder="Recommendation"
                className="input-archival w-full px-3 py-2 text-[13.5px]"
              />
            </label>
            <button
              type="submit"
              disabled={isReviewer || busy}
              className="btn-press btn-primary px-4 py-2 text-[13px] font-medium"
            >
              {busy ? "Generating..." : "Generate sealed .docx"}
            </button>
          </form>

          {/* Live Paper Document Mockup */}
          <div className="rounded-xl border border-[#e4e1d8] bg-[#f2f0ea] p-5">
            <div className="mb-3 flex items-center justify-between text-[11px] text-[#5c5950]">
              <span className="font-medium">Live paper preview</span>
              <span className="font-mono-data">A4 · .docx</span>
            </div>
            <article className="mx-auto flex min-h-[430px] flex-col justify-between rounded-sm border border-[#cfcbc0] bg-white p-7 text-[#2d2b26]">
              <div className="space-y-5">
                <div className="flex items-start justify-between gap-3 border-b border-[#141310] pb-3">
                  <div>
                    <div className="font-mono-data text-[10.5px] font-semibold tracking-[0.04em] text-[#141310]">
                      MRPL · LocalCodex Approval Note
                    </div>
                    <div className="mt-0.5 text-[11px] text-[#6f6b61]">
                      On-Premise Sovereign Engineering Record
                    </div>
                  </div>
                  <Badge tone="green">Zero Egress</Badge>
                </div>

                <h3 className="font-editorial text-[24px] leading-tight text-[#141310]">
                  {docTitle.trim() || "Untitled Approval Note"}
                </h3>

                <div className="space-y-1.5">
                  <div className="text-[11px] font-semibold text-[#5c5950]">
                    1. Executive Summary
                  </div>
                  <p className="text-[13px] leading-relaxed text-[#2d2b26]">
                    {docSummary.trim() || "Enter a summary to preview..."}
                  </p>
                </div>

                <div className="space-y-2">
                  <div className="text-[11px] font-semibold text-[#5c5950]">
                    2. Key Findings
                  </div>
                  <ol className="space-y-1.5 text-[13px]">
                    {(parsedDocFindings.length > 0
                      ? parsedDocFindings
                      : ["Add findings on the left..."]
                    ).map((line, i) => (
                      <li key={i} className="flex items-start gap-2.5">
                        <span className="font-mono-data mt-0.5 text-[11px] font-semibold tabular-nums text-[#1b5073]">
                          {String(i + 1).padStart(2, "0")}
                        </span>
                        <span>{line}</span>
                      </li>
                    ))}
                  </ol>
                </div>

                <div className="rounded-md bg-[#f2f0ea] px-4 py-3">
                  <div className="text-[10.5px] font-semibold text-[#5c5950]">
                    Recommendation
                  </div>
                  <p className="mt-1 text-[13px] font-medium text-[#141310]">
                    {docRecommendation.trim() || "Pending recommendation."}
                  </p>
                </div>
              </div>

              <div className="mt-8 flex items-end justify-between border-t border-[#e4e1d8] pt-4 text-[11px] text-[#6f6b61]">
                <div className="space-y-1">
                  <div className="h-px w-36 bg-[#cfcbc0]" />
                  <div>Authorized Signatory · {session.username}</div>
                </div>
                <div className="font-mono-data text-[10px]">SHA-256 on seal</div>
              </div>
            </article>
          </div>
        </section>
      )}

      {/* TAB 3: EXCEL (.XLSX) SPLIT-PANE + LIVE SPREADSHEET GRID */}
      {tab === "xlsx" && (
        <section className="animate-enter stagger-1 grid grid-cols-1 gap-6 lg:grid-cols-2 lg:items-start">
          <form
            onSubmit={(e) => void handleCreateXlsx(e)}
            className="surface-card space-y-5 p-6"
          >
            <h2 className="text-[13px] font-semibold text-[#141310]">
              Workbook Parameters
            </h2>
            <label className="block space-y-1.5 text-[12px] font-medium text-[#5c5950]">
              <span>Sheet name</span>
              <input
                value={sheetName}
                onChange={(e) => setSheetName(e.target.value)}
                placeholder="Sheet name"
                className="input-archival w-full px-3 py-2 text-[13.5px]"
              />
            </label>
            <label className="block space-y-1.5 text-[12px] font-medium text-[#5c5950]">
              <span>CSV rows</span>
              <textarea
                rows={5}
                spellCheck={false}
                value={csvRows}
                onChange={(e) => setCsvRows(e.target.value)}
                placeholder="CSV rows"
                className="input-archival font-mono-data w-full px-3 py-2 text-[12.5px]"
              />
            </label>
            <div className="grid grid-cols-2 gap-3">
              <label className="block space-y-1.5 text-[12px] font-medium text-[#5c5950]">
                <span>Formula cell</span>
                <input
                  value={formulaCell}
                  onChange={(e) => setFormulaCell(e.target.value)}
                  placeholder="e.g. B4"
                  className="input-archival font-mono-data w-full px-3 py-2 text-[13px]"
                />
              </label>
              <label className="block space-y-1.5 text-[12px] font-medium text-[#5c5950]">
                <span>Formula expression</span>
                <input
                  value={formulaExpr}
                  onChange={(e) => setFormulaExpr(e.target.value)}
                  placeholder="e.g. =B2*B3"
                  className="input-archival font-mono-data w-full px-3 py-2 text-[13px]"
                />
              </label>
            </div>
            <button
              type="submit"
              disabled={isReviewer || busy}
              className="btn-press btn-primary px-4 py-2 text-[13px] font-medium"
            >
              {busy ? "Generating..." : "Generate sealed .xlsx"}
            </button>
          </form>

          {/* Live Spreadsheet Grid Preview */}
          <div className="rounded-xl border border-[#e4e1d8] bg-[#f2f0ea] p-5">
            <div className="mb-3 flex items-center justify-between text-[11px] text-[#5c5950]">
              <span className="font-medium">Live spreadsheet preview</span>
              <span className="font-mono-data">{sheetName.trim() || "Sheet1"}</span>
            </div>

            <div className="overflow-hidden rounded-lg border border-[#cfcbc0] bg-white">
              {/* Formula bar */}
              <div className="flex items-center border-b border-[#e4e1d8] bg-[#f8f7f3] text-[12px]">
                <span className="font-mono-data border-r border-[#e4e1d8] px-3 py-1.5 font-semibold text-[#1b5073]">
                  {formulaCell.trim().toUpperCase() || "—"}
                </span>
                <span className="font-editorial border-r border-[#e4e1d8] px-2.5 py-1.5 italic text-[#6f6b61]">
                  fx
                </span>
                <span className="font-mono-data truncate px-3 py-1.5 text-[#141310]">
                  {formulaExpr.trim() || "No formula bound"}
                </span>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-[12px]">
                  <thead>
                    <tr className="bg-[#f2f0ea]">
                      <th className="w-10 border-r border-b border-[#e4e1d8] px-2 py-1.5 text-center font-mono-data text-[10.5px] font-medium text-[#6f6b61]">
                        #
                      </th>
                      {Array.from({ length: sheetPreview.cols }, (_, ci) => (
                        <th
                          key={ci}
                          className="border-r border-b border-[#e4e1d8] px-3 py-1.5 text-center font-mono-data text-[10.5px] font-semibold text-[#5c5950] last:border-r-0"
                        >
                          {colIndexToLetter(ci)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {Array.from({ length: sheetPreview.rowCount }, (_, ri) => (
                      <tr key={ri}>
                        <td className="border-r border-b border-[#e4e1d8] bg-[#f2f0ea] px-2 py-1.5 text-center font-mono-data text-[10.5px] tabular-nums text-[#6f6b61]">
                          {ri + 1}
                        </td>
                        {Array.from({ length: sheetPreview.cols }, (_, ci) => {
                          const isFormula =
                            sheetPreview.targetRef?.row === ri &&
                            sheetPreview.targetRef?.col === ci;
                          const cellVal = sheetPreview.rows[ri]?.[ci] ?? "";
                          const isHeader = ri === 0;
                          return (
                            <td
                              key={ci}
                              className={`border-r border-b border-[#e4e1d8] px-3 py-1.5 last:border-r-0 ${
                                isFormula
                                  ? "bg-[#e5f0f7] font-mono-data font-semibold text-[#1b5073] outline-2 -outline-offset-2 outline-[#1b5073]"
                                  : isHeader
                                    ? "bg-[#f8f7f3] font-semibold text-[#141310]"
                                    : "font-mono-data tabular-nums text-[#2d2b26]"
                              }`}
                            >
                              {isFormula ? formulaExpr.trim() || cellVal : cellVal}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="flex items-center gap-1 border-t border-[#e4e1d8] bg-[#f8f7f3] px-3 py-1.5">
                <span className="rounded border border-[#cfcbc0] bg-white px-2.5 py-0.5 text-[11px] font-medium text-[#141310]">
                  {sheetName.trim() || "Sheet1"}
                </span>
              </div>
            </div>
          </div>
        </section>
      )}

      {/* TAB 4: BOARD DECK (.PPTX) SPLIT-PANE + LIVE 16:9 SLIDE MOCKUP */}
      {tab === "pptx" && (
        <section className="animate-enter stagger-1 grid grid-cols-1 gap-6 lg:grid-cols-2 lg:items-start">
          <form
            onSubmit={(e) => void handleCreatePptx(e)}
            className="surface-card space-y-5 p-6"
          >
            <h2 className="text-[13px] font-semibold text-[#141310]">
              Board Deck Parameters
            </h2>
            <label className="block space-y-1.5 text-[12px] font-medium text-[#5c5950]">
              <span>Deck title</span>
              <input
                value={deckTitle}
                onChange={(e) => setDeckTitle(e.target.value)}
                placeholder="Deck title"
                className="input-archival w-full px-3 py-2 text-[13.5px]"
              />
            </label>
            <label className="block space-y-1.5 text-[12px] font-medium text-[#5c5950]">
              <span>Subtitle</span>
              <input
                value={deckSubtitle}
                onChange={(e) => setDeckSubtitle(e.target.value)}
                placeholder="Subtitle"
                className="input-archival w-full px-3 py-2 text-[13.5px]"
              />
            </label>
            <label className="block space-y-1.5 text-[12px] font-medium text-[#5c5950]">
              <span>Executive summary bullets (one per line)</span>
              <textarea
                rows={4}
                value={deckBullets}
                onChange={(e) => setDeckBullets(e.target.value)}
                placeholder="Executive summary bullets (one per line)"
                className="input-archival w-full px-3 py-2 text-[13.5px]"
              />
            </label>
            <button
              type="submit"
              disabled={isReviewer || busy}
              className="btn-press btn-primary px-4 py-2 text-[13px] font-medium"
            >
              {busy ? "Generating..." : "Generate sealed .pptx"}
            </button>
          </form>

          {/* Live 16:9 Slide Mockup */}
          <div className="space-y-4 rounded-xl border border-[#e4e1d8] bg-[#f2f0ea] p-5">
            <div className="flex items-center justify-between text-[11px] text-[#5c5950]">
              <span className="font-medium">Live 16:9 slide preview</span>
              <span className="font-mono-data">Slide 01 / 02</span>
            </div>

            <div className="aspect-video flex flex-col justify-between rounded-sm border border-[#cfcbc0] bg-[#ffffff] p-6 sm:p-7">
              <div className="space-y-4">
                <div className="border-b border-[#e4e1d8] pb-3">
                  <h3 className="font-editorial text-[22px] leading-tight text-[#141310] sm:text-[26px]">
                    {deckTitle.trim() || "Executive Briefing"}
                  </h3>
                  <p className="mt-1 text-[12.5px] text-[#5c5950]">
                    {deckSubtitle.trim() || "Sovereign Local AI Summary"}
                  </p>
                </div>

                <ul className="space-y-2 text-[12.5px] leading-snug text-[#2d2b26]">
                  {(parsedDeckBullets.length > 0
                    ? parsedDeckBullets
                    : ["Add executive bullets on the left..."]
                  )
                    .slice(0, 5)
                    .map((bullet, i) => (
                      <li key={i} className="flex items-start gap-2.5">
                        <span
                          aria-hidden="true"
                          className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-[#1b5073]"
                        />
                        <span>{bullet}</span>
                      </li>
                    ))}
                </ul>
              </div>

              <div className="flex items-center justify-between border-t border-[#e4e1d8] pt-2.5 text-[10px] text-[#6f6b61]">
                <span className="font-mono-data">
                  Zero Egress · Sovereign Local AI
                </span>
                <span className="font-mono-data tabular-nums">01</span>
              </div>
            </div>

            {/* Compact Slide 2 preview bar */}
            <div className="flex items-center justify-between rounded border border-[#e4e1d8] bg-white px-4 py-2.5 text-[12px]">
              <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                <span className="font-medium text-[#141310]">
                  Slide 02: Recommendation &amp; Next Steps
                </span>
                <span aria-hidden="true" className="text-[#cfcbc0]">·</span>
                <span className="text-[#6f6b61]">
                  Zero-egress archive + SHA-256 checksum
                </span>
              </div>
              <Badge tone="neutral">Included</Badge>
            </div>
          </div>
        </section>
      )}

      {/* SHARED SHA-256 SEALED DELIVERABLE STRIP */}
      {tab !== "sandbox" && deliverableResult && (
        <section className="surface-card overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#e4e1d8] bg-[#f2f0ea] px-5 py-3">
            <div className="flex flex-wrap items-center gap-2.5">
              <Badge tone={deliverableResult.status === "ok" ? "green" : "red"}>
                {deliverableResult.status === "ok" ? "QA Verified" : "Error"}
              </Badge>
              {artifactPath && (
                <span className="font-mono-data text-[12px] font-medium text-[#141310]">
                  {artifactPath}
                </span>
              )}
              {artifactSha && (
                <button
                  type="button"
                  onClick={() => void copyText(artifactSha, "sha")}
                  className="btn-press font-mono-data inline-flex items-center gap-1 rounded border border-[#e4e1d8] bg-white px-2 py-0.5 text-[11px] text-[#5c5950] hover:text-[#141310]"
                  title={artifactSha}
                >
                  {copiedKey === "sha" ? (
                    <>
                      <CheckIcon className="h-3 w-3 text-[#23533a]" />
                      Copied SHA-256
                    </>
                  ) : (
                    <>
                      <CopyIcon className="h-3 w-3" />
                      sha256 {artifactSha.slice(0, 12)}…
                    </>
                  )}
                </button>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {artifactPath && artifactPath.endsWith(".xlsx") && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleVerifyWorkbook(artifactPath)}
                  className="btn-press btn-secondary px-3 py-1.5 text-[11.5px] font-medium"
                >
                  Verify Workbook
                </button>
              )}
              {artifactPath && (
                <button
                  type="button"
                  onClick={() => {
                    const rel = relArtifactPath(artifactPath);
                    const fname = rel.split("/").pop() || "artifact";
                    void downloadArtifact(session.token, rel, fname).catch(
                      (err) =>
                        setError(
                          err instanceof Error ? err.message : "Download failed.",
                        ),
                    );
                  }}
                  className="btn-press btn-primary inline-flex items-center gap-1.5 px-3 py-1.5 text-[11.5px] font-medium"
                >
                  <DownloadIcon className="h-3.5 w-3.5" />
                  Download
                </button>
              )}
              <button
                type="button"
                onClick={() => setShowRawJson((v) => !v)}
                className="btn-press btn-ghost inline-flex items-center gap-1 px-2.5 py-1.5 text-[11.5px]"
              >
                {showRawJson ? (
                  <>
                    <ChevronUpIcon className="h-3.5 w-3.5" />
                    Hide JSON
                  </>
                ) : (
                  <>
                    <ChevronDownIcon className="h-3.5 w-3.5" />
                    Raw JSON
                  </>
                )}
              </button>
            </div>
          </div>

          {workbookCheck && (
            <div className="border-b border-[#cfe0d4] bg-[#eaf2ec] px-5 py-3.5">
              <div className="mb-1.5 flex items-center gap-2">
                <CheckIcon className="h-4 w-4 text-[#23533a]" />
                <span className="text-[12px] font-semibold text-[#23533a]">
                  Workbook QA Verification
                </span>
              </div>
              <pre className="font-mono-data overflow-x-auto text-[12px] leading-relaxed text-[#23533a]">
                {JSON.stringify(workbookCheck, null, 2)}
              </pre>
            </div>
          )}

          {showRawJson && (
            <pre className="font-mono-data overflow-x-auto bg-white p-5 text-[12px] leading-relaxed text-[#2d2b26]">
              {JSON.stringify(deliverableResult, null, 2)}
            </pre>
          )}
        </section>
      )}
    </div>
  );
}
