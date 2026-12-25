import { useState, type FormEvent } from "react";
import { Badge } from "../components/Badge";
import { runWorker } from "../services/api";
import type { Session, WorkerResponse } from "../types/api";

interface SandboxPageProps {
  session: Session;
}

const DEFAULT_CODE = `# Isolated local Python calculation (--network none)
pressure_bar = 14.5
safety_factor = 1.35
design_pressure = pressure_bar * safety_factor
print(f"Design pressure: {design_pressure:.2f} bar")`;

export function SandboxPage({ session }: SandboxPageProps) {
  const isReviewer = session.role === "reviewer";
  const [tab, setTab] = useState<"sandbox" | "deliverables">("sandbox");

  // Sandbox state
  const [code, setCode] = useState(DEFAULT_CODE);
  const [busy, setBusy] = useState(false);
  const [sandboxResult, setSandboxResult] = useState<WorkerResponse | null>(null);
  const [error, setError] = useState("");

  // Deliverables state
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
  const [deliverableResult, setDeliverableResult] =
    useState<WorkerResponse | null>(null);

  async function handleSandboxAction(action: "check_safety" | "run_calc") {
    if (isReviewer || busy || !code.trim()) return;
    setError("");
    setBusy(true);
    try {
      const res = await runWorker(session.token, {
        worker: "sandbox",
        action,
        args: { code, timeout_s: 10 },
      });
      setSandboxResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Sandbox execution failed.");
    } finally {
      setBusy(false);
    }
  }

  async function handleCreateApprovalNote(e: FormEvent) {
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
            .map((line, idx) => ({
              title: `Finding ${idx + 1}`,
              detail: line,
            })),
          recommendation: docRecommendation.trim(),
        },
      });
      setDeliverableResult(res);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to generate .docx note.",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-10">
      <header className="animate-enter flex flex-wrap items-end justify-between gap-4">
        <div className="space-y-2">
          <h1 className="font-editorial text-[34px] text-[#111111]">
            Sandbox &amp; Deliverables
          </h1>
          <p className="text-[14px] text-[#787774]">
            Run isolated Python calculations or generate SHA-256 sealed Word
            approval notes locally.
          </p>
        </div>

        <div className="inline-flex rounded-md border border-[#eaeaea] bg-white p-0.5">
          <button
            type="button"
            onClick={() => setTab("sandbox")}
            className={`btn-press rounded px-3 py-1.5 text-[12px] font-medium ${
              tab === "sandbox"
                ? "bg-[#111111] text-white"
                : "text-[#787774] hover:text-[#111111]"
            }`}
          >
            Python Sandbox
          </button>
          <button
            type="button"
            onClick={() => setTab("deliverables")}
            className={`btn-press rounded px-3 py-1.5 text-[12px] font-medium ${
              tab === "deliverables"
                ? "bg-[#111111] text-white"
                : "text-[#787774] hover:text-[#111111]"
            }`}
          >
            Approval Note (.docx)
          </button>
        </div>
      </header>

      {isReviewer && (
        <div className="rounded-lg border border-[#efe2ba] bg-[#fbf3db] px-4 py-3 text-[13px] text-[#956400]">
          Reviewer role is read-only — code execution and deliverable generation
          are disabled.
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="rounded-lg border border-[#f4d4d4] bg-[#fdebeb] px-4 py-3 text-[13px] text-[#9f2f2d]"
        >
          {error}
        </div>
      )}

      {tab === "sandbox" ? (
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

          {sandboxResult && (
            <div className="surface-card space-y-2.5 p-5">
              <div className="flex items-center gap-2">
                <Badge
                  tone={sandboxResult.status === "ok" ? "green" : "red"}
                >
                  {sandboxResult.status || "done"}
                </Badge>
                <span className="font-mono-data text-[11px] text-[#787774]">
                  {sandboxResult.task_id ? String(sandboxResult.task_id) : "sandbox"}
                </span>
              </div>
              <pre className="font-mono-data overflow-x-auto rounded-md bg-[#f4f3ef] p-4 text-[12px] leading-relaxed text-[#2f3437]">
                {JSON.stringify(
                  sandboxResult.result ?? sandboxResult,
                  null,
                  2,
                )}
              </pre>
            </div>
          )}
        </section>
      ) : (
        <section className="animate-enter stagger-1 space-y-4">
          <form
            onSubmit={(e) => void handleCreateApprovalNote(e)}
            className="surface-card space-y-5 p-6"
          >
            <div className="space-y-1.5">
              <label
                htmlFor="doc-title"
                className="block text-[12px] font-medium text-[#2f3437]"
              >
                Title
              </label>
              <input
                id="doc-title"
                value={docTitle}
                onChange={(e) => setDocTitle(e.target.value)}
                disabled={isReviewer}
                className="w-full rounded-md border border-[#eaeaea] bg-[#fbfbfa] px-3 py-2 text-[14px] text-[#111111] outline-none focus:border-[#111111] focus:bg-white"
              />
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="doc-summary"
                className="block text-[12px] font-medium text-[#2f3437]"
              >
                Executive summary
              </label>
              <textarea
                id="doc-summary"
                rows={3}
                value={docSummary}
                onChange={(e) => setDocSummary(e.target.value)}
                disabled={isReviewer}
                className="w-full rounded-md border border-[#eaeaea] bg-[#fbfbfa] px-3 py-2 text-[14px] text-[#111111] outline-none focus:border-[#111111] focus:bg-white"
              />
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="doc-findings"
                className="block text-[12px] font-medium text-[#2f3437]"
              >
                Key findings (one per line)
              </label>
              <textarea
                id="doc-findings"
                rows={4}
                value={docFindings}
                onChange={(e) => setDocFindings(e.target.value)}
                disabled={isReviewer}
                className="w-full rounded-md border border-[#eaeaea] bg-[#fbfbfa] px-3 py-2 text-[14px] text-[#111111] outline-none focus:border-[#111111] focus:bg-white"
              />
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="doc-rec"
                className="block text-[12px] font-medium text-[#2f3437]"
              >
                Recommendation
              </label>
              <input
                id="doc-rec"
                value={docRecommendation}
                onChange={(e) => setDocRecommendation(e.target.value)}
                disabled={isReviewer}
                className="w-full rounded-md border border-[#eaeaea] bg-[#fbfbfa] px-3 py-2 text-[14px] text-[#111111] outline-none focus:border-[#111111] focus:bg-white"
              />
            </div>

            <button
              type="submit"
              disabled={isReviewer || busy}
              className="btn-press btn-primary px-4 py-2 text-[13px] font-medium"
            >
              {busy ? "Generating..." : "Generate sealed .docx"}
            </button>
          </form>

          {deliverableResult && (
            <div className="surface-card space-y-2.5 p-5">
              <div className="flex flex-wrap items-center gap-2">
                <Badge
                  tone={deliverableResult.status === "ok" ? "green" : "red"}
                >
                  {deliverableResult.status === "ok" ? "Sealed .docx created" : "Error"}
                </Badge>
                {typeof deliverableResult.artifact_path === "string" && (
                  <span className="font-mono-data text-[12px] text-[#111111]">
                    {deliverableResult.artifact_path}
                  </span>
                )}
              </div>
              <pre className="font-mono-data overflow-x-auto rounded-md bg-[#f4f3ef] p-4 text-[12px] leading-relaxed text-[#2f3437]">
                {JSON.stringify(deliverableResult, null, 2)}
              </pre>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
