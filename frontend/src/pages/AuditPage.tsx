import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { Badge } from "../components/Badge";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CloseIcon,
  CopyIcon,
  DownloadIcon,
  RefreshIcon,
  SearchIcon,
  ShieldIcon,
} from "../components/Icons";
import { getAuditEvents, getComplianceReport } from "../services/api";
import type { AuditEvent, AuditResponse, Session } from "../types/api";

interface AuditPageProps {
  session: Session;
}

type DecisionFilter = "all" | "ok" | "error" | "logged";

interface ParsedAuditRow {
  event: AuditEvent;
  index: number;
  seq: string;
  eventType: string;
  detailTag: string;
  actor: string;
  role: string;
  decision: string;
  decisionBucket: "ok" | "error" | "logged";
  eventHash: string;
  prevHash: string;
  timestamp: string;
  payload: Record<string, unknown>;
}

function downloadJsonl(events: AuditEvent[]): void {
  const lines = events.map((entry) => JSON.stringify(entry)).join("\n");
  const blob = new Blob([lines ? `${lines}\n` : ""], {
    type: "application/x-ndjson;charset=utf-8",
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `localcodex-audit-${Date.now()}.jsonl`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

function parseAuditRow(evt: AuditEvent, idx: number): ParsedAuditRow {
  let parsedPayload: Record<string, unknown> = {};
  if (typeof evt.payload === "string") {
    try {
      parsedPayload = JSON.parse(evt.payload) as Record<string, unknown>;
    } catch {
      parsedPayload = {};
    }
  } else if (evt.payload && typeof evt.payload === "object") {
    parsedPayload = evt.payload as Record<string, unknown>;
  }
  const actor = String(evt.actor || parsedPayload.actor || "—");
  const role = String(evt.role || parsedPayload.role || "system");
  const decision = String(
    evt.decision || parsedPayload.status || parsedPayload.policy_rule || "logged",
  );
  const lowerDecision = decision.toLowerCase();
  const decisionBucket: "ok" | "error" | "logged" =
    lowerDecision === "ok" ||
    lowerDecision === "allow" ||
    lowerDecision === "approved"
      ? "ok"
      : lowerDecision === "error" || lowerDecision === "deny"
        ? "error"
        : "logged";
  const detailTag = parsedPayload.worker
    ? `${String(parsedPayload.worker)}:${String(parsedPayload.action || "")}`
    : parsedPayload.model_id
      ? String(parsedPayload.model_id)
      : "";
  const eventHash = String(evt.event_hash || evt.hash || "");
  const prevHash = String(evt.prev_hash || "");
  const eventType = String(evt.event_type || evt.action || "event");
  const seq = typeof evt.seq === "number" ? String(evt.seq) : String(idx + 1);
  const timestamp = evt.timestamp ? String(evt.timestamp) : "";

  return {
    event: evt,
    index: idx,
    seq,
    eventType,
    detailTag,
    actor,
    role,
    decision,
    decisionBucket,
    eventHash,
    prevHash,
    timestamp,
    payload: parsedPayload,
  };
}

function formatFieldLabel(key: string): string {
  return key
    .replace(/_/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

export function AuditPage({ session }: AuditPageProps) {
  const [data, setData] = useState<AuditResponse | null>(null);
  const [report, setReport] = useState<{
    report: Record<string, unknown>;
    report_sha256: string;
  } | null>(null);
  const [reportView, setReportView] = useState<"formatted" | "raw">("formatted");
  const [query, setQuery] = useState("");
  const [decisionFilter, setDecisionFilter] = useState<DecisionFilter>("all");
  const [selectedChainIndex, setSelectedChainIndex] = useState<number | null>(null);
  const [expandedRowKey, setExpandedRowKey] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const refresh = useCallback(async () => {
    setError("");
    setLoading(true);
    try {
      const res = await getAuditEvents(session.token);
      setData(res);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Unable to load audit ledger (Admin or Reviewer role required).",
      );
    } finally {
      setLoading(false);
    }
  }, [session.token]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function copyText(text: string, key: string) {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(null), 1500);
    } catch {
      // ignore clipboard errors
    }
  }

  const parsedRows = useMemo(
    () => (data?.events ?? []).map((evt, idx) => parseAuditRow(evt, idx)),
    [data],
  );

  // Most recent up to 10 events for the interactive SHA-256 chain strip
  const chainSlice = useMemo(() => parsedRows.slice(-10), [parsedRows]);

  const selectedChainRow = useMemo(() => {
    if (selectedChainIndex === null) return null;
    return parsedRows.find((r) => r.index === selectedChainIndex) ?? null;
  }, [parsedRows, selectedChainIndex]);

  const filterCounts = useMemo(() => {
    const counts = { all: parsedRows.length, ok: 0, error: 0, logged: 0 };
    for (const r of parsedRows) {
      counts[r.decisionBucket]++;
    }
    return counts;
  }, [parsedRows]);

  const filteredRows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return parsedRows.filter((row) => {
      if (decisionFilter !== "all" && row.decisionBucket !== decisionFilter) {
        return false;
      }
      if (!q) return true;
      return JSON.stringify(row.event).toLowerCase().includes(q);
    });
  }, [parsedRows, query, decisionFilter]);

  const reportEntries = useMemo(() => {
    if (!report) return [];
    return Object.entries(report.report);
  }, [report]);

  // Pure-SVG chain dimensions
  const blockW = 128;
  const blockH = 68;
  const blockGap = 24;
  const chainSvgW = Math.max(
    640,
    chainSlice.length * blockW + Math.max(0, chainSlice.length - 1) * blockGap + 24,
  );
  const chainSvgH = blockH + 28;

  return (
    <div className="space-y-8">
      <header className="animate-enter flex flex-wrap items-end justify-between gap-4">
        <div className="space-y-2">
          <h1 className="font-editorial text-[34px] leading-tight text-[#141310]">
            Audit Ledger
          </h1>
          <p className="max-w-2xl text-[14px] text-[#5c5950]">
            Append-only SHA-256 hash-chained record of local operator actions
            and sovereignty compliance proofs.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void refresh()}
            disabled={loading}
            className="btn-press btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-[12px] font-medium"
          >
            <RefreshIcon className="h-3.5 w-3.5" />
            Refresh
          </button>
          <button
            type="button"
            onClick={() => {
              setError("");
              void getComplianceReport(session.token)
                .then((res) => {
                  setReport(res);
                  setReportView("formatted");
                })
                .catch((err) =>
                  setError(
                    err instanceof Error
                      ? err.message
                      : "Failed to generate compliance report.",
                  ),
                );
            }}
            className="btn-press btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-[12px] font-medium"
          >
            <ShieldIcon className="h-3.5 w-3.5" />
            Compliance Report
          </button>
          <button
            type="button"
            disabled={!data || data.events.length === 0}
            onClick={() => data && downloadJsonl(data.events)}
            className="btn-press btn-primary inline-flex items-center gap-1.5 px-3 py-1.5 text-[12px] font-medium"
          >
            <DownloadIcon className="h-3.5 w-3.5" />
            Export JSONL
          </button>
        </div>
      </header>

      {error && (
        <div
          role="alert"
          className="rounded-lg border border-[#ebc8c7] bg-[#f9e7e7] px-4 py-3 text-[13px] text-[#8c2624]"
        >
          {error}
        </div>
      )}

      {/* Integrity Header Strip */}
      <section className="surface-card animate-enter stagger-1 grid grid-cols-1 divide-y divide-[#e4e1d8] sm:grid-cols-3 sm:divide-x sm:divide-y-0">
        <div className="px-5 py-4">
          <div className="text-[11px] font-medium text-[#5c5950]">
            Chain Integrity
          </div>
          <div className="mt-1.5">
            <Badge tone={data ? (data.valid ? "green" : "red") : "neutral"}>
              {data ? (data.valid ? "Verified" : "Integrity Error") : "Loading"}
            </Badge>
          </div>
        </div>
        <div className="px-5 py-4">
          <div className="text-[11px] font-medium text-[#5c5950]">
            Total Events
          </div>
          <div className="font-mono-data mt-1 text-[18px] font-semibold tabular-nums text-[#141310]">
            {data?.count ?? 0}
          </div>
        </div>
        <div className="px-5 py-4">
          <div className="text-[11px] font-medium text-[#5c5950]">
            Head Hash
          </div>
          <div className="mt-1 flex items-center gap-2">
            <span
              className="font-mono-data truncate text-[12.5px] text-[#2d2b26]"
              title={data?.head_hash}
            >
              {data?.head_hash ? `${data.head_hash.slice(0, 20)}…` : "—"}
            </span>
            {data?.head_hash && (
              <button
                type="button"
                onClick={() => void copyText(data.head_hash, "head-hash")}
                className="btn-press inline-flex shrink-0 items-center gap-1 rounded border border-[#e4e1d8] bg-[#f8f7f3] px-2 py-0.5 text-[11px] text-[#5c5950] hover:border-[#cfcbc0] hover:text-[#141310]"
              >
                {copiedKey === "head-hash" ? (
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
        </div>
      </section>

      {/* Formatted Sovereignty Compliance Certificate Sheet */}
      {report && (
        <section className="surface-card animate-enter p-2.5">
          <div className="rounded-lg border border-[#cfe0d4] bg-[#f8f7f3]">
            {/* Certificate header */}
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#cfe0d4] bg-[#eaf2ec] px-6 py-4">
              <div className="flex items-center gap-3">
                <div className="flex h-9 w-9 items-center justify-center rounded-full border border-[#cfe0d4] bg-white text-[#23533a]">
                  <ShieldIcon className="h-4.5 w-4.5" />
                </div>
                <div>
                  <h2 className="font-editorial text-[21px] leading-tight text-[#141310]">
                    Sovereignty Compliance Certificate
                  </h2>
                  <div className="text-[12px] text-[#23533a]">
                    On-premise cryptographic verification snapshot
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <div className="inline-flex rounded-md border border-[#cfe0d4] bg-white p-0.5">
                  <button
                    type="button"
                    onClick={() => setReportView("formatted")}
                    className={`rounded px-2.5 py-1 text-[11px] font-medium ${
                      reportView === "formatted"
                        ? "bg-[#23533a] text-white"
                        : "text-[#5c5950] hover:text-[#141310]"
                    }`}
                  >
                    Formatted
                  </button>
                  <button
                    type="button"
                    onClick={() => setReportView("raw")}
                    className={`rounded px-2.5 py-1 text-[11px] font-medium ${
                      reportView === "raw"
                        ? "bg-[#23533a] text-white"
                        : "text-[#5c5950] hover:text-[#141310]"
                    }`}
                  >
                    Raw JSON
                  </button>
                </div>

                <button
                  type="button"
                  onClick={() => {
                    const blob = new Blob([JSON.stringify(report, null, 2)], {
                      type: "application/json;charset=utf-8",
                    });
                    const url = URL.createObjectURL(blob);
                    const a = document.createElement("a");
                    a.href = url;
                    a.download = `localcodex-sovereignty-report-${Date.now()}.json`;
                    document.body.appendChild(a);
                    a.click();
                    a.remove();
                    URL.revokeObjectURL(url);
                  }}
                  className="btn-press btn-secondary inline-flex items-center gap-1.5 px-3 py-1 text-[11px] font-medium"
                >
                  <DownloadIcon className="h-3.5 w-3.5" />
                  Download JSON
                </button>

                <button
                  type="button"
                  onClick={() => setReport(null)}
                  className="btn-press btn-ghost px-2 py-1 text-[11px]"
                >
                  Dismiss
                </button>
              </div>
            </div>

            {reportView === "formatted" ? (
              <div className="space-y-5 bg-white px-6 py-5">
                <dl className="grid grid-cols-1 divide-y divide-[#e4e1d8] sm:grid-cols-2 sm:gap-x-8">
                  {reportEntries.map(([key, val]) => {
                    const isBool = typeof val === "boolean";
                    const isExternalCalls = key === "external_calls";
                    const isHash = key.includes("hash") || key.includes("sha256");
                    const displayVal =
                      typeof val === "object" && val !== null
                        ? JSON.stringify(val)
                        : String(val);

                    return (
                      <div
                        key={key}
                        className="flex items-center justify-between gap-4 py-3"
                      >
                        <dt className="text-[12px] font-medium text-[#5c5950]">
                          {formatFieldLabel(key)}
                        </dt>
                        <dd className="min-w-0 text-right">
                          {isBool ? (
                            <Badge tone={val ? "green" : "red"}>
                              {val ? "Verified" : "Failed"}
                            </Badge>
                          ) : isExternalCalls ? (
                            <Badge tone={Number(val) === 0 ? "green" : "red"}>
                              {String(val)} external calls
                            </Badge>
                          ) : (
                            <span
                              className={`font-mono-data inline-block max-w-[240px] truncate text-[12px] text-[#141310] ${
                                isHash ? "tabular-nums" : ""
                              }`}
                              title={displayVal}
                            >
                              {displayVal}
                            </span>
                          )}
                        </dd>
                      </div>
                    );
                  })}
                </dl>

                {/* Full SHA-256 seal */}
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-[#e4e1d8] bg-[#f2f0ea] px-4 py-3">
                  <div className="min-w-0">
                    <div className="text-[10.5px] font-semibold text-[#5c5950]">
                      Cryptographic Report Seal (SHA-256)
                    </div>
                    <div className="font-mono-data mt-0.5 break-all text-[11.5px] text-[#141310]">
                      {report.report_sha256}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void copyText(report.report_sha256, "report-sha")}
                    className="btn-press btn-secondary inline-flex shrink-0 items-center gap-1.5 px-3 py-1.5 text-[11px] font-medium"
                  >
                    {copiedKey === "report-sha" ? (
                      <>
                        <CheckIcon className="h-3.5 w-3.5 text-[#23533a]" />
                        <span className="text-[#23533a]">Copied</span>
                      </>
                    ) : (
                      <>
                        <CopyIcon className="h-3.5 w-3.5" />
                        Copy Seal
                      </>
                    )}
                  </button>
                </div>
              </div>
            ) : (
              <pre className="font-mono-data overflow-x-auto bg-white p-5 text-[12px] leading-relaxed text-[#2d2b26]">
                {JSON.stringify(report.report, null, 2)}
              </pre>
            )}
          </div>
        </section>
      )}

      {/* Interactive Pure-SVG SHA-256 Hash-Chain Strip */}
      {chainSlice.length > 0 && (
        <section className="surface-card animate-enter stagger-2 overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#e4e1d8] bg-[#f2f0ea] px-5 py-3">
            <h2 className="text-[13px] font-semibold text-[#141310]">
              Recent Hash-Chain Links (Last {chainSlice.length})
            </h2>
            <span className="text-[11.5px] text-[#5c5950]">
              Click any block to inspect its payload and hashes
            </span>
          </div>

          <div className="overflow-x-auto bg-white px-4 py-4">
            <svg
              width={chainSvgW}
              height={chainSvgH}
              viewBox={`0 0 ${chainSvgW} ${chainSvgH}`}
              className="select-none"
              role="img"
              aria-label={`Interactive SHA-256 hash chain showing ${chainSlice.length} linked audit blocks`}
            >
              <defs>
                <marker
                  id="audit-chain-arrow"
                  viewBox="0 0 8 8"
                  refX="7"
                  refY="4"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto"
                >
                  <path d="M 0 1 L 7 4 L 0 7 z" fill="#6f6b61" />
                </marker>
              </defs>

              {chainSlice.map((row, i) => {
                const x = 12 + i * (blockW + blockGap);
                const y = 12;
                const isSelected = selectedChainIndex === row.index;
                const dotColor =
                  row.decisionBucket === "ok"
                    ? "#23533a"
                    : row.decisionBucket === "error"
                      ? "#8c2624"
                      : "#6f6b61";
                const shortType =
                  row.eventType.length > 16
                    ? `${row.eventType.slice(0, 15)}…`
                    : row.eventType;
                const shortHash = row.eventHash
                  ? row.eventHash.slice(0, 10)
                  : "no-hash";

                return (
                  <g key={`${row.eventHash}-${row.index}`}>
                    {/* Directional arrow from previous block */}
                    {i > 0 && (
                      <line
                        x1={x - blockGap + 2}
                        y1={y + blockH / 2}
                        x2={x - 3}
                        y2={y + blockH / 2}
                        stroke="#6f6b61"
                        strokeWidth={1.2}
                        markerEnd="url(#audit-chain-arrow)"
                      />
                    )}

                    <g
                      onClick={() =>
                        setSelectedChainIndex((prev) =>
                          prev === row.index ? null : row.index,
                        )
                      }
                      className="cursor-pointer"
                    >
                      <rect
                        x={x}
                        y={y}
                        width={blockW}
                        height={blockH}
                        rx={7}
                        fill={isSelected ? "#e5f0f7" : "#f8f7f3"}
                        stroke={isSelected ? "#1b5073" : "#cfcbc0"}
                        strokeWidth={isSelected ? 1.8 : 1}
                      />
                      <circle cx={x + 14} cy={y + 16} r={4} fill={dotColor} />
                      <text
                        x={x + 24}
                        y={y + 19.5}
                        fontSize="10.5"
                        fontWeight="600"
                        fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                        fill="#141310"
                      >
                        #{row.seq}
                      </text>
                      <text
                        x={x + 12}
                        y={y + 39}
                        fontSize="10.5"
                        fontFamily="system-ui, -apple-system, sans-serif"
                        fill="#2d2b26"
                      >
                        {shortType}
                      </text>
                      <text
                        x={x + 12}
                        y={y + 56}
                        fontSize="9.5"
                        fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                        fill="#5c5950"
                      >
                        {shortHash}…
                      </text>
                    </g>
                  </g>
                );
              })}
            </svg>
          </div>

          {/* Inline Block Inspector Sheet */}
          {selectedChainRow && (
            <div className="space-y-4 border-t border-[#e4e1d8] bg-[#f2f0ea] px-5 py-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono-data text-[12px] font-semibold text-[#141310]">
                    Block #{selectedChainRow.seq}
                  </span>
                  <Badge tone="neutral">{selectedChainRow.eventType}</Badge>
                  <Badge
                    tone={
                      selectedChainRow.decisionBucket === "ok"
                        ? "green"
                        : selectedChainRow.decisionBucket === "error"
                          ? "red"
                          : "neutral"
                    }
                  >
                    {selectedChainRow.decision}
                  </Badge>
                  {selectedChainRow.timestamp && (
                    <span className="font-mono-data text-[11px] text-[#5c5950]">
                      {selectedChainRow.timestamp}
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => setSelectedChainIndex(null)}
                  className="btn-press btn-ghost inline-flex items-center gap-1 px-2 py-1 text-[11px]"
                >
                  <CloseIcon className="h-3.5 w-3.5" />
                  Close
                </button>
              </div>

              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                <div className="rounded-md border border-[#e4e1d8] bg-white px-3.5 py-2.5">
                  <div className="flex items-center justify-between text-[10.5px] font-medium text-[#5c5950]">
                    <span>event_hash</span>
                    {selectedChainRow.eventHash && (
                      <button
                        type="button"
                        onClick={() =>
                          void copyText(selectedChainRow.eventHash, "insp-hash")
                        }
                        className="inline-flex items-center gap-1 text-[#1b5073] hover:underline"
                      >
                        {copiedKey === "insp-hash" ? "Copied" : "Copy"}
                      </button>
                    )}
                  </div>
                  <div className="font-mono-data mt-1 break-all text-[11.5px] text-[#141310]">
                    {selectedChainRow.eventHash || "—"}
                  </div>
                </div>

                <div className="rounded-md border border-[#e4e1d8] bg-white px-3.5 py-2.5">
                  <div className="flex items-center justify-between text-[10.5px] font-medium text-[#5c5950]">
                    <span>prev_hash</span>
                    {selectedChainRow.prevHash && (
                      <button
                        type="button"
                        onClick={() =>
                          void copyText(selectedChainRow.prevHash, "insp-prev")
                        }
                        className="inline-flex items-center gap-1 text-[#1b5073] hover:underline"
                      >
                        {copiedKey === "insp-prev" ? "Copied" : "Copy"}
                      </button>
                    )}
                  </div>
                  <div className="font-mono-data mt-1 break-all text-[11.5px] text-[#141310]">
                    {selectedChainRow.prevHash || "GENESIS"}
                  </div>
                </div>
              </div>

              <div className="rounded-md border border-[#e4e1d8] bg-white">
                <div className="flex items-center justify-between border-b border-[#e4e1d8] px-3.5 py-2 text-[11px] font-medium text-[#5c5950]">
                  <span>
                    Actor: {selectedChainRow.actor} ({selectedChainRow.role})
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      void copyText(
                        JSON.stringify(selectedChainRow.payload, null, 2),
                        "insp-payload",
                      )
                    }
                    className="inline-flex items-center gap-1 text-[#1b5073] hover:underline"
                  >
                    {copiedKey === "insp-payload" ? "Copied JSON" : "Copy JSON"}
                  </button>
                </div>
                <pre className="font-mono-data max-h-52 overflow-auto p-3.5 text-[11.5px] leading-relaxed text-[#2d2b26]">
                  {JSON.stringify(selectedChainRow.payload, null, 2)}
                </pre>
              </div>
            </div>
          )}
        </section>
      )}

      {/* Filter Pills + Search + Expandable Ledger Table */}
      <section className="surface-card animate-enter stagger-3 overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#e4e1d8] px-4 py-3">
          <div className="flex flex-1 items-center gap-2.5 min-w-[220px]">
            <SearchIcon className="h-4 w-4 shrink-0 text-[#6f6b61]" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filter audit events by actor, action, or hash..."
              className="w-full bg-transparent text-[13px] text-[#141310] placeholder-[#6f6b61] outline-none"
            />
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                { id: "all", label: "All", count: filterCounts.all },
                { id: "ok", label: "OK / Allow", count: filterCounts.ok },
                { id: "error", label: "Error / Deny", count: filterCounts.error },
                { id: "logged", label: "Logged", count: filterCounts.logged },
              ] as const
            ).map((pill) => {
              const active = decisionFilter === pill.id;
              return (
                <button
                  key={pill.id}
                  type="button"
                  onClick={() => setDecisionFilter(pill.id)}
                  className={`btn-press inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                    active
                      ? "border-[#141310] bg-[#141310] text-white"
                      : "border-[#e4e1d8] bg-[#f8f7f3] text-[#5c5950] hover:border-[#cfcbc0] hover:text-[#141310]"
                  }`}
                >
                  <span>{pill.label}</span>
                  <span
                    className={`font-mono-data tabular-nums ${
                      active ? "text-white/80" : "text-[#6f6b61]"
                    }`}
                  >
                    {pill.count}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-[13px]">
            <thead>
              <tr className="border-b border-[#e4e1d8] bg-[#f2f0ea] text-[11.5px] font-semibold text-[#5c5950]">
                <th className="w-10 px-3 py-2.5" aria-label="Expand row" />
                <th className="px-4 py-2.5">Event</th>
                <th className="px-4 py-2.5">Actor</th>
                <th className="px-4 py-2.5">Role</th>
                <th className="px-4 py-2.5">Decision</th>
                <th className="px-4 py-2.5">Hash</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#e4e1d8] bg-white">
              {filteredRows.length === 0 ? (
                <tr>
                  <td
                    colSpan={6}
                    className="px-4 py-12 text-center text-[13px] text-[#5c5950]"
                  >
                    No audit events match the current filter. Run a task or
                    worker to append to the hash chain.
                  </td>
                </tr>
              ) : (
                filteredRows.map((row) => {
                  const rowKey = `${row.eventHash || row.index}-${row.index}`;
                  const isExpanded = expandedRowKey === rowKey;

                  return (
                    <Fragment key={rowKey}>
                      <tr
                        onClick={() =>
                          setExpandedRowKey((prev) =>
                            prev === rowKey ? null : rowKey,
                          )
                        }
                        className="cursor-pointer hover:bg-[#f8f7f3]"
                      >
                        <td className="px-3 py-3 text-[#6f6b61]">
                          {isExpanded ? (
                            <ChevronUpIcon className="h-3.5 w-3.5" />
                          ) : (
                            <ChevronDownIcon className="h-3.5 w-3.5" />
                          )}
                        </td>
                        <td className="px-4 py-3">
                          <div className="font-medium text-[#141310]">
                            {row.eventType}
                          </div>
                          {row.detailTag && (
                            <div className="font-mono-data text-[11px] text-[#5c5950]">
                              {row.detailTag}
                            </div>
                          )}
                        </td>
                        <td className="font-mono-data px-4 py-3 text-[12px] text-[#2d2b26]">
                          {row.actor}
                        </td>
                        <td className="px-4 py-3">
                          <Badge tone="neutral">{row.role}</Badge>
                        </td>
                        <td className="px-4 py-3">
                          <Badge
                            tone={
                              row.decisionBucket === "ok"
                                ? "green"
                                : row.decisionBucket === "error"
                                  ? "red"
                                  : "neutral"
                            }
                          >
                            {row.decision}
                          </Badge>
                        </td>
                        <td
                          className="font-mono-data px-4 py-3 text-[11.5px] text-[#5c5950]"
                          title={row.eventHash}
                        >
                          {row.eventHash
                            ? `${row.eventHash.slice(0, 14)}…`
                            : "—"}
                        </td>
                      </tr>

                      {isExpanded && (
                        <tr className="bg-[#f2f0ea]">
                          <td colSpan={6} className="px-5 py-4">
                            <div className="space-y-3">
                              <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px]">
                                <div className="font-mono-data flex flex-wrap items-center gap-x-4 gap-y-1 text-[#5c5950]">
                                  <span>
                                    seq:{" "}
                                    <strong className="text-[#141310]">
                                      #{row.seq}
                                    </strong>
                                  </span>
                                  {row.timestamp && (
                                    <span>ts: {row.timestamp}</span>
                                  )}
                                  {row.prevHash && (
                                    <span title={row.prevHash}>
                                      prev: {row.prevHash.slice(0, 16)}…
                                    </span>
                                  )}
                                </div>
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void copyText(
                                      JSON.stringify(row.event, null, 2),
                                      `row-${rowKey}`,
                                    );
                                  }}
                                  className="btn-press btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium"
                                >
                                  {copiedKey === `row-${rowKey}` ? (
                                    <>
                                      <CheckIcon className="h-3 w-3 text-[#23533a]" />
                                      Copied
                                    </>
                                  ) : (
                                    <>
                                      <CopyIcon className="h-3 w-3" />
                                      Copy event JSON
                                    </>
                                  )}
                                </button>
                              </div>

                              <pre className="font-mono-data max-h-56 overflow-auto rounded-md border border-[#e4e1d8] bg-white p-3.5 text-[11.5px] leading-relaxed text-[#2d2b26]">
                                {JSON.stringify(row.payload, null, 2)}
                              </pre>
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
