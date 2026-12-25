import { useState, type FormEvent } from "react";
import { Badge } from "../components/Badge";
import { DownloadIcon } from "../components/Icons";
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

const DEFAULT_CSV_ROWS = `Parameter,Value,Unit
Operating Pressure,14.5,bar
Safety Factor,1.35,x
Shell Temp,340,C`;

function relArtifactPath(fullPath: string): string {
  return fullPath.replace(/^artifacts\//, "");
}

export function SandboxPage({ session }: SandboxPageProps) {
  const isReviewer = session.role === "reviewer";
  const [tab, setTab] = useState<StudioTab>("sandbox");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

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
  const [formulaCell, setFormulaCell] = useState("B4");
  const [formulaExpr, setFormulaExpr] = useState("=B2*B3");

  // PPTX
  const [deckTitle, setDeckTitle] = useState("Unit-04 Readiness Briefing");
  const [deckSubtitle, setDeckSubtitle] = useState("Sovereign Local AI Summary");
  const [deckBullets, setDeckBullets] = useState(
    "Zero external network calls across all inspections\nPSV-401 set pressure verified at 16.5 bar(g)\nRecommended continued operation with 12-month review",
  );

  const [deliverableResult, setDeliverableResult] =
    useState<WorkerResponse | null>(null);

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
          findings: docFindings
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean)
            .map((line, idx) => ({ title: `Finding ${idx + 1}`, detail: line })),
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
    setBusy(true);
    try {
      const stamp = Date.now();
      const bullets = deckBullets
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const res = await runWorker(session.token, {
        worker: "deliverables",
        action: "create_board_deck",
        args: {
          output_path: `artifacts/board-deck-${stamp}.pptx`,
          title: deckTitle.trim() || "Executive Briefing",
          subtitle: deckSubtitle.trim(),
          slides: [
            { title: "Executive Summary", bullets },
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

  const tabs: Array<{ id: StudioTab; label: string }> = [
    { id: "sandbox", label: "Sandbox" },
    { id: "docx", label: "Word (.docx)" },
    { id: "xlsx", label: "Excel (.xlsx)" },
    { id: "pptx", label: "Deck (.pptx)" },
  ];

  const artifactPath =
    typeof deliverableResult?.artifact_path === "string"
      ? deliverableResult.artifact_path
      : null;

  return (
    <div className="space-y-10">
      <header className="animate-enter flex flex-wrap items-end justify-between gap-4">
        <div className="space-y-2">
          <h1 className="font-editorial text-[34px] text-[#111111]">
            Sandbox &amp; Deliverables
          </h1>
          <p className="text-[14px] text-[#787774]">
            Isolated Python execution and SHA-256 sealed Word, Excel, and
            PowerPoint generation.
          </p>
        </div>

        <div className="inline-flex flex-wrap rounded-md border border-[#eaeaea] bg-white p-0.5">
          {tabs.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => {
                setTab(t.id);
                setError("");
              }}
              className={`btn-press rounded px-3 py-1.5 text-[12px] font-medium ${
                tab === t.id
                  ? "bg-[#111111] text-white"
                  : "text-[#787774] hover:text-[#111111]"
              }`}
            >
              {t.label}
            </button>
          ))}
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

      {tab === "sandbox" && (
        <section className="animate-enter stagger-1 space-y-4">
          <div className="surface-card overflow-hidden">
            <div className="flex items-center justify-between border-b border-[#eaeaea] bg-[#fbfbfa] px-4 py-2.5">
              <div className="flex items-center gap-2">
                <Badge tone="green">Isolated · No Network</Badge>
                <span className="font-mono-data text-[11px] text-[#9b9a97]">
                  python3 -I
                </span>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={isReviewer || busy}
                  onClick={() => void handleSandboxAction("docker_cmd")}
                  className="btn-press btn-secondary px-3 py-1 text-[12px] font-medium"
                >
                  Docker cmd
                </button>
                <button
                  type="button"
                  disabled={isReviewer || busy}
                  onClick={() => void handleSandboxAction("check_safety")}
                  className="btn-press btn-secondary px-3 py-1 text-[12px] font-medium"
                >
                  Safety check
                </button>
                <button
                  type="button"
                  disabled={isReviewer || busy}
                  onClick={() => void handleSandboxAction("run_calc")}
                  className="btn-press btn-primary px-3 py-1 text-[12px] font-medium"
                >
                  {busy ? "Running..." : "Run code"}
                </button>
              </div>
            </div>

            <textarea
              rows={9}
              spellCheck={false}
              value={code}
              onChange={(e) => setCode(e.target.value)}
              disabled={isReviewer}
              className="font-mono-data w-full resize-y bg-white p-5 text-[13px] leading-relaxed text-[#111111] outline-none"
            />
          </div>

          {sandboxResult && (() => {
            const payload = (sandboxResult.result ?? sandboxResult) as {
              ok?: boolean;
              safe?: boolean;
              stdout?: string;
              stderr?: string;
              exit_code?: number;
              duration_ms?: number;
              violations?: string[];
              command?: string[];
            };
            const isPolicyBlock =
              typeof payload.stderr === "string" &&
              payload.stderr.includes("Script rejected by safety policy");
            const isOk =
              payload.ok === true ||
              payload.safe === true ||
              Array.isArray(payload.command);
            return (
              <div className="surface-card space-y-3 p-5">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone={isOk ? "green" : isPolicyBlock ? "yellow" : "red"}>
                    {Array.isArray(payload.command)
                      ? "Docker Isolation Command"
                      : payload.safe !== undefined
                        ? payload.safe
                          ? "Safe"
                          : "Blocked by Policy"
                        : payload.ok
                          ? "Executed"
                          : isPolicyBlock
                            ? "Blocked by Policy"
                            : "Failed"}
                  </Badge>
                  {typeof payload.exit_code === "number" && (
                    <Badge tone="neutral">exit {payload.exit_code}</Badge>
                  )}
                  {typeof payload.duration_ms === "number" && (
                    <span className="font-mono-data text-[11px] text-[#9b9a97]">
                      {payload.duration_ms.toFixed(1)} ms
                    </span>
                  )}
                </div>

                {Array.isArray(payload.command) && (
                  <pre className="font-mono-data overflow-x-auto rounded-md bg-[#f4f3ef] p-4 text-[12px] leading-relaxed text-[#111111]">
                    {payload.command.join(" ")}
                  </pre>
                )}

                {typeof payload.stdout === "string" && payload.stdout.length > 0 && (
                  <div className="space-y-1">
                    <div className="text-[11px] font-medium uppercase tracking-[0.06em] text-[#9b9a97]">
                      Output
                    </div>
                    <pre className="font-mono-data overflow-x-auto rounded-md bg-[#f4f3ef] p-4 text-[13px] leading-relaxed text-[#111111]">
                      {payload.stdout}
                    </pre>
                  </div>
                )}

                {typeof payload.stderr === "string" && payload.stderr.length > 0 && (
                  <div className="space-y-1">
                    <div
                      className={`text-[11px] font-medium uppercase tracking-[0.06em] ${
                        isPolicyBlock ? "text-[#956400]" : "text-[#9f2f2d]"
                      }`}
                    >
                      {isPolicyBlock ? "Safety Guard (Expected Protection)" : "Stderr"}
                    </div>
                    <pre
                      className={`font-mono-data overflow-x-auto rounded-md p-4 text-[12px] leading-relaxed ${
                        isPolicyBlock
                          ? "border border-[#efe2ba] bg-[#fbf3db] text-[#956400]"
                          : "bg-[#fdebeb] text-[#9f2f2d]"
                      }`}
                    >
                      {payload.stderr}
                    </pre>
                  </div>
                )}

                {Array.isArray(payload.violations) &&
                  payload.violations.length > 0 &&
                  !(
                    typeof payload.stderr === "string" &&
                    payload.stderr.includes("Script rejected by safety policy")
                  ) && (
                    <ul className="space-y-1 rounded-md bg-[#fdebeb] p-3 text-[12px] text-[#9f2f2d]">
                      {payload.violations.map((v, i) => (
                        <li key={i}>• {v}</li>
                      ))}
                    </ul>
                  )}
              </div>
            );
          })()}
        </section>
      )}

      {tab === "docx" && (
        <form
          onSubmit={(e) => void handleCreateDocx(e)}
          className="surface-card space-y-5 p-6"
        >
          <input
            value={docTitle}
            onChange={(e) => setDocTitle(e.target.value)}
            placeholder="Title"
            className="w-full rounded-md border border-[#eaeaea] bg-[#fbfbfa] px-3 py-2 text-[14px] text-[#111111] outline-none focus:border-[#111111] focus:bg-white"
          />
          <textarea
            rows={3}
            value={docSummary}
            onChange={(e) => setDocSummary(e.target.value)}
            placeholder="Executive summary"
            className="w-full rounded-md border border-[#eaeaea] bg-[#fbfbfa] px-3 py-2 text-[14px] text-[#111111] outline-none focus:border-[#111111] focus:bg-white"
          />
          <textarea
            rows={4}
            value={docFindings}
            onChange={(e) => setDocFindings(e.target.value)}
            placeholder="Key findings (one per line)"
            className="w-full rounded-md border border-[#eaeaea] bg-[#fbfbfa] px-3 py-2 text-[14px] text-[#111111] outline-none focus:border-[#111111] focus:bg-white"
          />
          <input
            value={docRecommendation}
            onChange={(e) => setDocRecommendation(e.target.value)}
            placeholder="Recommendation"
            className="w-full rounded-md border border-[#eaeaea] bg-[#fbfbfa] px-3 py-2 text-[14px] text-[#111111] outline-none focus:border-[#111111] focus:bg-white"
          />
          <button
            type="submit"
            disabled={isReviewer || busy}
            className="btn-press btn-primary px-4 py-2 text-[13px] font-medium"
          >
            {busy ? "Generating..." : "Generate sealed .docx"}
          </button>
        </form>
      )}

      {tab === "xlsx" && (
        <form
          onSubmit={(e) => void handleCreateXlsx(e)}
          className="surface-card space-y-5 p-6"
        >
          <input
            value={sheetName}
            onChange={(e) => setSheetName(e.target.value)}
            placeholder="Sheet name"
            className="w-full rounded-md border border-[#eaeaea] bg-[#fbfbfa] px-3 py-2 text-[14px] text-[#111111] outline-none focus:border-[#111111] focus:bg-white"
          />
          <textarea
            rows={5}
            spellCheck={false}
            value={csvRows}
            onChange={(e) => setCsvRows(e.target.value)}
            placeholder="CSV rows"
            className="font-mono-data w-full rounded-md border border-[#eaeaea] bg-[#fbfbfa] px-3 py-2 text-[13px] text-[#111111] outline-none focus:border-[#111111] focus:bg-white"
          />
          <div className="grid grid-cols-2 gap-3">
            <input
              value={formulaCell}
              onChange={(e) => setFormulaCell(e.target.value)}
              placeholder="Formula cell (e.g. B4)"
              className="font-mono-data rounded-md border border-[#eaeaea] bg-[#fbfbfa] px-3 py-2 text-[13px] text-[#111111] outline-none focus:border-[#111111] focus:bg-white"
            />
            <input
              value={formulaExpr}
              onChange={(e) => setFormulaExpr(e.target.value)}
              placeholder="Formula (e.g. =B2*B3)"
              className="font-mono-data rounded-md border border-[#eaeaea] bg-[#fbfbfa] px-3 py-2 text-[13px] text-[#111111] outline-none focus:border-[#111111] focus:bg-white"
            />
          </div>
          <button
            type="submit"
            disabled={isReviewer || busy}
            className="btn-press btn-primary px-4 py-2 text-[13px] font-medium"
          >
            {busy ? "Generating..." : "Generate sealed .xlsx"}
          </button>
        </form>
      )}

      {tab === "pptx" && (
        <form
          onSubmit={(e) => void handleCreatePptx(e)}
          className="surface-card space-y-5 p-6"
        >
          <input
            value={deckTitle}
            onChange={(e) => setDeckTitle(e.target.value)}
            placeholder="Deck title"
            className="w-full rounded-md border border-[#eaeaea] bg-[#fbfbfa] px-3 py-2 text-[14px] text-[#111111] outline-none focus:border-[#111111] focus:bg-white"
          />
          <input
            value={deckSubtitle}
            onChange={(e) => setDeckSubtitle(e.target.value)}
            placeholder="Subtitle"
            className="w-full rounded-md border border-[#eaeaea] bg-[#fbfbfa] px-3 py-2 text-[14px] text-[#111111] outline-none focus:border-[#111111] focus:bg-white"
          />
          <textarea
            rows={4}
            value={deckBullets}
            onChange={(e) => setDeckBullets(e.target.value)}
            placeholder="Executive summary bullets (one per line)"
            className="w-full rounded-md border border-[#eaeaea] bg-[#fbfbfa] px-3 py-2 text-[14px] text-[#111111] outline-none focus:border-[#111111] focus:bg-white"
          />
          <button
            type="submit"
            disabled={isReviewer || busy}
            className="btn-press btn-primary px-4 py-2 text-[13px] font-medium"
          >
            {busy ? "Generating..." : "Generate sealed .pptx"}
          </button>
        </form>
      )}

      {tab !== "sandbox" && deliverableResult && (
        <div className="surface-card space-y-3 p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone={deliverableResult.status === "ok" ? "green" : "red"}>
                {deliverableResult.status === "ok" ? "QA Verified" : "Error"}
              </Badge>
              {artifactPath && (
                <span className="font-mono-data text-[12px] text-[#111111]">
                  {artifactPath}
                </span>
              )}
            </div>
            {artifactPath && (
              <div className="flex items-center gap-2">
                {artifactPath.endsWith(".xlsx") && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleVerifyWorkbook(artifactPath)}
                    className="btn-press btn-secondary px-3 py-1.5 text-[11px] font-medium"
                  >
                    Verify formulas
                  </button>
                )}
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
                  className="btn-press btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-[11px] font-medium"
                >
                  <DownloadIcon className="h-3.5 w-3.5" />
                  Download
                </button>
              </div>
            )}
          </div>
          {workbookCheck && (
            <pre className="font-mono-data overflow-x-auto rounded-md border border-[#dce7da] bg-[#edf3ec]/60 p-3 text-[12px] text-[#346538]">
              {JSON.stringify(workbookCheck, null, 2)}
            </pre>
          )}
          <pre className="font-mono-data overflow-x-auto rounded-md bg-[#f4f3ef] p-4 text-[12px] leading-relaxed text-[#2f3437]">
            {JSON.stringify(deliverableResult, null, 2)}
          </pre>
        </div>
      )}
    </div>
  );
}
