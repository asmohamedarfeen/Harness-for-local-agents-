import { Fragment, useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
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
import { getAuditEvents, getComplianceReport, getHealth, type AuditEventWithTimestamp, type AuditResponseWithHealth, type HealthResponseWithAudit } from "../services/api";
import type { Session } from "../types/api";

interface AuditPageProps {
  session: Session;
}

type DecisionFilter = "all" | "ok" | "error" | "logged";

interface ParsedRow {
  event: AuditEventWithTimestamp;
  index: number;
  seq: string;
  eventType: string;
  detailTag: string;
  actor: string;
  role: string;
  decision: string;
  bucket: "ok" | "error" | "logged";
  eventHash: string;
  prevHash: string;
  timestamp: string;
  payload: Record<string, unknown>;
}

function formatAuditTimestamp(evt: AuditEventWithTimestamp): string {
  if (typeof evt.timestamp_ms === "number" && Number.isFinite(evt.timestamp_ms) && evt.timestamp_ms > 0) {
    try {
      return new Date(evt.timestamp_ms).toISOString();
    } catch {
      return String(evt.timestamp_ms);
    }
  }
  return evt.timestamp ? String(evt.timestamp) : "";
}

function downloadFile(content: string, filename: string, mime: string) {
  const url = URL.createObjectURL(new Blob([content], { type: mime }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function parseRow(evt: AuditEventWithTimestamp, idx: number): ParsedRow {
  let payload: Record<string, unknown> = {};
  if (typeof evt.payload === "string") {
    try { payload = JSON.parse(evt.payload) as Record<string, unknown>; } catch { payload = {}; }
  } else if (evt.payload && typeof evt.payload === "object") {
    payload = evt.payload as Record<string, unknown>;
  }
  const decision = String(evt.decision || payload.status || payload.policy_rule || "logged");
  const lower = decision.toLowerCase();
  const bucket: "ok" | "error" | "logged" =
    lower === "ok" || lower === "allow" || lower === "approved"
      ? "ok"
      : lower === "error" || lower === "deny"
        ? "error"
        : "logged";
  return {
    event: evt,
    index: idx,
    seq: typeof evt.seq === "number" ? String(evt.seq) : String(idx + 1),
    eventType: String(evt.event_type || evt.action || "event"),
    detailTag: payload.worker ? `${String(payload.worker)}:${String(payload.action || "")}` : payload.model_id ? String(payload.model_id) : "",
    actor: String(evt.actor || payload.actor || "—"),
    role: String(evt.role || payload.role || "system"),
    decision,
    bucket,
    eventHash: String(evt.event_hash || evt.hash || ""),
    prevHash: String(evt.prev_hash || ""),
    timestamp: formatAuditTimestamp(evt),
    payload,
  };
}

const formatLabel = (k: string) => k.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

/** Pure-JSX syntax-toned JSON renderer (zero dangerouslySetInnerHTML). */
function renderJsonNode(value: unknown, indent = 0): ReactNode {
  const pad = "  ".repeat(indent);
  const innerPad = "  ".repeat(indent + 1);
  if (value === null) return <span className="text-[#c4b5fd]">null</span>;
  if (typeof value === "boolean") return <span className="text-[#c4b5fd]">{value ? "true" : "false"}</span>;
  if (typeof value === "number") return <span className="text-[#fcd34d]">{String(value)}</span>;
  if (typeof value === "string") return <span className="text-[#86efac]">{JSON.stringify(value)}</span>;
  if (Array.isArray(value)) {
    if (value.length === 0) return <span className="text-[#a1a1aa]">[]</span>;
    return (
      <>
        <span className="text-[#a1a1aa]">[</span>
        {"\n"}
        {value.map((item, i) => (
          <Fragment key={i}>
            {innerPad}
            {renderJsonNode(item, indent + 1)}
            {i < value.length - 1 ? <span className="text-[#a1a1aa]">,</span> : null}
            {"\n"}
          </Fragment>
        ))}
        {pad}
        <span className="text-[#a1a1aa]">]</span>
      </>
    );
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return <span className="text-[#a1a1aa]">{"{}"}</span>;
    return (
      <>
        <span className="text-[#a1a1aa]">{"{"}</span>
        {"\n"}
        {entries.map(([k, v], i) => (
          <Fragment key={k}>
            {innerPad}
            <span className="text-[#7dd3fc]">{JSON.stringify(k)}</span>
            <span className="text-[#a1a1aa]">: </span>
            {renderJsonNode(v, indent + 1)}
            {i < entries.length - 1 ? <span className="text-[#a1a1aa]">,</span> : null}
            {"\n"}
          </Fragment>
        ))}
        {pad}
        <span className="text-[#a1a1aa]">{"}"}</span>
      </>
    );
  }
  return <span className="text-[#e4e4e7]">{String(value)}</span>;
}

export function AuditPage({ session }: AuditPageProps) {
  const [data, setData] = useState<AuditResponseWithHealth | null>(null);
  const [health, setHealth] = useState<HealthResponseWithAudit | null>(null);
  const [report, setReport] = useState<{ report: Record<string, unknown>; report_sha256: string } | null>(null);
  const [reportRaw, setReportRaw] = useState(false);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<DecisionFilter>("all");
  const [chainIdx, setChainIdx] = useState<number | null>(null);
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const refresh = useCallback(async () => {
    setError("");
    setLoading(true);
    try {
      const [auditRes, healthRes] = await Promise.all([
        getAuditEvents(session.token),
        getHealth().catch(() => null),
      ]);
      setData(auditRes);
      if (healthRes) setHealth(healthRes);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to load audit ledger.");
    } finally {
      setLoading(false);
    }
  }, [session.token]);

  useEffect(() => { void refresh(); }, [refresh]);

  async function copy(text: string, key: string) {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(null), 1500);
    } catch { /* ignore */ }
  }

  const rows = useMemo(() => (data?.events ?? []).map((e, i) => parseRow(e, i)), [data]);
  const chainSlice = useMemo(() => rows.slice(-8), [rows]);
  const selectedChain = useMemo(() => (chainIdx === null ? null : rows.find((r) => r.index === chainIdx) ?? null), [rows, chainIdx]);

  const counts = useMemo(() => {
    const c = { all: rows.length, ok: 0, error: 0, logged: 0 };
    for (const r of rows) c[r.bucket]++;
    return c;
  }, [rows]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return rows.filter((r) => (filter === "all" || r.bucket === filter) && (!q || JSON.stringify(r.event).toLowerCase().includes(q)));
  }, [rows, query, filter]);

  return (
    <div className="animate-enter space-y-4">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-[20px] font-semibold tracking-[-0.025em] text-[#09090b]">Audit</h1>
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => void refresh()}
            disabled={loading}
            className="btn-press btn-secondary inline-flex items-center gap-1.5 px-2.5 py-1.5 text-[12px] font-medium"
          >
            <RefreshIcon className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            Refresh
          </button>
          <button
            type="button"
            onClick={() => {
              setError("");
              void getComplianceReport(session.token)
                .then((res) => { setReport(res); setReportRaw(false); })
                .catch((err) => setError(err instanceof Error ? err.message : "Failed to generate report."));
            }}
            className="btn-press btn-secondary inline-flex items-center gap-1.5 px-2.5 py-1.5 text-[12px] font-medium"
          >
            <ShieldIcon className="h-3.5 w-3.5" />
            Compliance Report
          </button>
          <button
            type="button"
            disabled={!data?.events.length}
            onClick={() => {
              if (!data) return;
              const lines = data.events.map((e) => JSON.stringify(e)).join("\n");
              downloadFile(lines ? `${lines}\n` : "", `localcodex-audit-${Date.now()}.jsonl`, "application/x-ndjson;charset=utf-8");
            }}
            className="btn-press btn-primary inline-flex items-center gap-1.5 px-2.5 py-1.5 text-[12px] font-medium"
          >
            <DownloadIcon className="h-3.5 w-3.5" />
            Export JSONL
          </button>
        </div>
      </header>

      {error && (
        <div role="alert" className="rounded-md border border-[#fecaca] bg-[#fef2f2] px-3 py-2 text-[12px] text-[#991b1b]">
          {error}
        </div>
      )}

      {(data?.audit_write_error || health?.audit_write_error) && (
        <div role="alert" className="rounded-md border border-[#fecaca] bg-[#fef2f2] px-3 py-2 text-[12px] text-[#991b1b]">
          <strong className="font-semibold">Audit persistence error: </strong>
          {data?.audit_write_error || health?.audit_write_error}
        </div>
      )}

      {/* Sharp 3-cell Integrity Bar */}
      <section className="surface-card grid grid-cols-1 divide-y divide-[#e4e4e7] sm:grid-cols-3 sm:divide-x sm:divide-y-0">
        <div className="flex items-center justify-between gap-2 px-4 py-3">
          <span className="text-[10.5px] font-semibold uppercase tracking-wide text-[#71717a]">Chain</span>
          <div className="flex flex-wrap items-center justify-end gap-1.5">
            {health?.audit_persisted && (
              <Badge tone="neutral" className="font-mono-data px-1.5 py-0.5 text-[10px]">
                Persisted · JSONL
              </Badge>
            )}
            {data ? (
              data.valid ? (
                <span className="inline-flex items-center gap-1.5 rounded-md border border-[#bbf7d0] bg-[#f0fdf4] px-2 py-0.5 text-[11px] font-semibold text-[#166534]">
                  <span className="animate-soft-pulse h-1.5 w-1.5 rounded-full bg-[#166534]" />
                  Verified
                </span>
              ) : (
                <span className="inline-flex items-center gap-1.5 rounded-md border border-[#fecaca] bg-[#fef2f2] px-2 py-0.5 text-[11px] font-semibold text-[#991b1b]">
                  <span className="animate-soft-pulse h-1.5 w-1.5 rounded-full bg-[#991b1b]" />
                  Invalid
                </span>
              )
            ) : error ? (
              <Badge tone="yellow" dot>Restricted</Badge>
            ) : (
              <Badge tone="neutral" dot>Loading</Badge>
            )}
          </div>
        </div>
        <div className="flex items-center justify-between px-4 py-3">
          <span className="text-[10.5px] font-semibold uppercase tracking-wide text-[#71717a]">Events</span>
          <span className="font-mono-data text-[14px] font-semibold text-[#09090b]">{data?.count ?? health?.audit_count ?? 0}</span>
        </div>
        <div className="flex items-center justify-between gap-2 px-4 py-3">
          <span className="text-[10.5px] font-semibold uppercase tracking-wide text-[#71717a]">Head Hash</span>
          {data?.head_hash ? (
            <button
              type="button"
              onClick={() => void copy(data.head_hash, "head")}
              title={data.head_hash}
              className="btn-press font-mono-data inline-flex min-w-0 items-center gap-1.5 rounded-md border border-[#27272a] bg-[#0f1115] px-2 py-0.5 text-[11px] text-[#e4e4e7] hover:bg-[#181b22]"
            >
              <span className="truncate">{data.head_hash.slice(0, 14)}…</span>
              {copiedKey === "head" ? <CheckIcon className="h-3 w-3 shrink-0 text-[#86efac]" /> : <CopyIcon className="h-3 w-3 shrink-0 text-[#a1a1aa]" />}
            </button>
          ) : (
            <span className="font-mono-data text-[12px] text-[#a1a1aa]">—</span>
          )}
        </div>
      </section>

      {/* Interactive SHA-256 Hash-Chain Strip + Dark Carbon Block Inspector */}
      {chainSlice.length > 0 && (
        <section className="surface-card overflow-hidden">
          <div className="flex items-center gap-1.5 overflow-x-auto px-3.5 py-2.5">
            <span className="mr-1 shrink-0 text-[10.5px] font-semibold uppercase tracking-wide text-[#71717a]">
              SHA-256 Chain
            </span>
            {chainSlice.map((r, i) => {
              const active = chainIdx === r.index;
              const dot = r.bucket === "ok" ? "bg-[#22c55e]" : r.bucket === "error" ? "bg-[#ef4444]" : "bg-[#71717a]";
              return (
                <Fragment key={`${r.eventHash}-${r.index}`}>
                  {i > 0 && (
                    <span aria-hidden="true" className="font-mono-data shrink-0 text-[11px] text-[#a1a1aa]">→</span>
                  )}
                  <button
                    type="button"
                    onClick={() => setChainIdx((prev) => (prev === r.index ? null : r.index))}
                    className={`btn-press font-mono-data inline-flex shrink-0 items-center gap-1.5 rounded-md border px-2 py-1 text-[11px] ${
                      active
                        ? "border-[#0f1115] bg-[#0f1115] font-medium text-white shadow-[0_2px_6px_rgba(9,9,11,0.18)]"
                        : "border-[#e4e4e7] bg-[#fafafa] text-[#27272a] hover:border-[#a1a1aa] hover:bg-white"
                    }`}
                  >
                    <span className={`h-1.5 w-1.5 rounded-full ${dot}`} />
                    <span>#{r.seq}</span>
                    <span className={active ? "text-[#a1a1aa]" : "text-[#71717a]"}>
                      {r.eventHash ? r.eventHash.slice(0, 7) : "—"}
                    </span>
                  </button>
                </Fragment>
              );
            })}
          </div>

          {selectedChain && (
            <div className="surface-ide border-t border-[#27272a] bg-[#0f1115] text-[#e4e4e7]">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#27272a] bg-[#161920] px-3.5 py-2">
                <div className="flex flex-wrap items-center gap-2 text-[11.5px]">
                  <span className="font-mono-data font-semibold text-white">Block #{selectedChain.seq}</span>
                  <span className="rounded border border-[#27272a] bg-[#0f1115] px-1.5 py-0.5 font-mono-data text-[10.5px] text-[#e4e4e7]">
                    {selectedChain.eventType}
                  </span>
                  <span
                    className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-mono-data text-[10.5px] font-medium ${
                      selectedChain.bucket === "ok"
                        ? "bg-[#166534]/30 text-[#86efac]"
                        : selectedChain.bucket === "error"
                          ? "bg-[#991b1b]/30 text-[#fca5a5]"
                          : "bg-[#27272a] text-[#d4d4d8]"
                    }`}
                  >
                    {selectedChain.decision}
                  </span>
                  <span className="font-mono-data text-[#a1a1aa]">{selectedChain.actor}</span>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => void copy(selectedChain.eventHash, "c-hash")}
                    className="btn-press rounded border border-[#27272a] bg-[#0f1115] px-2 py-0.5 text-[11px] text-[#e4e4e7] hover:border-[#52525b]"
                  >
                    {copiedKey === "c-hash" ? "Copied Hash" : "Copy Hash"}
                  </button>
                  <button
                    type="button"
                    onClick={() => void copy(JSON.stringify(selectedChain.payload, null, 2), "c-json")}
                    className="btn-press rounded border border-[#27272a] bg-[#0f1115] px-2 py-0.5 text-[11px] text-[#e4e4e7] hover:border-[#52525b]"
                  >
                    {copiedKey === "c-json" ? "Copied JSON" : "Copy JSON"}
                  </button>
                  <button
                    type="button"
                    onClick={() => setChainIdx(null)}
                    aria-label="Close block inspector"
                    className="btn-press rounded p-1 text-[#a1a1aa] hover:bg-[#27272a] hover:text-white"
                  >
                    <CloseIcon className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              {/* Hash lineage strip */}
              <div className="grid grid-cols-1 gap-1.5 border-b border-[#27272a] px-3.5 py-2 font-mono-data text-[10.5px] sm:grid-cols-2">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="shrink-0 text-[#71717a]">event_hash</span>
                  <span className="truncate text-[#86efac]" title={selectedChain.eventHash}>{selectedChain.eventHash || "—"}</span>
                </div>
                <div className="flex min-w-0 items-center gap-2">
                  <span className="shrink-0 text-[#71717a]">prev_hash</span>
                  <span className="truncate text-[#a1a1aa]" title={selectedChain.prevHash}>{selectedChain.prevHash || "genesis"}</span>
                </div>
              </div>

              <pre className="font-mono-data max-h-56 overflow-auto p-3.5 text-[11.5px] leading-relaxed">
                {renderJsonNode(selectedChain.payload)}
              </pre>
            </div>
          )}
        </section>
      )}

      {/* Formatted Sovereignty Compliance Certificate */}
      {report && (
        <section className="surface-elevated overflow-hidden border-[#bbf7d0]">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#bbf7d0] bg-[#f0fdf4] px-3.5 py-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex h-6 w-6 items-center justify-center rounded-md bg-[#166534] text-white">
                <ShieldIcon className="h-3.5 w-3.5" />
              </div>
              <span className="text-[12.5px] font-semibold text-[#166534]">Sovereignty Compliance Certificate</span>
              <Badge tone="green" dot>Verified</Badge>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => void copy(report.report_sha256, "seal")}
                title={report.report_sha256}
                className="btn-press font-mono-data inline-flex items-center gap-1.5 rounded-md border border-[#27272a] bg-[#0f1115] px-2 py-0.5 text-[11px] text-[#e4e4e7] hover:bg-[#181b22]"
              >
                {copiedKey === "seal" ? <CheckIcon className="h-3 w-3 text-[#86efac]" /> : <CopyIcon className="h-3 w-3 text-[#a1a1aa]" />}
                {copiedKey === "seal" ? "Copied Seal" : `sha256:${report.report_sha256.slice(0, 12)}…`}
              </button>
              <div className="inline-flex rounded-md border border-[#e4e4e7] bg-[#f4f4f5] p-0.5">
                <button
                  type="button"
                  onClick={() => setReportRaw(false)}
                  className={`btn-press rounded px-2 py-0.5 text-[11px] font-medium ${
                    !reportRaw ? "bg-white text-[#09090b] shadow-[0_1px_2px_rgba(9,9,11,0.08)]" : "text-[#52525b]"
                  }`}
                >
                  Grid
                </button>
                <button
                  type="button"
                  onClick={() => setReportRaw(true)}
                  className={`btn-press rounded px-2 py-0.5 text-[11px] font-medium ${
                    reportRaw ? "bg-[#0f1115] text-[#f4f4f5]" : "text-[#52525b]"
                  }`}
                >
                  Raw
                </button>
              </div>
              <button
                type="button"
                onClick={() => downloadFile(JSON.stringify(report, null, 2), `localcodex-sovereignty-report-${Date.now()}.json`, "application/json;charset=utf-8")}
                className="btn-press btn-secondary inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium"
              >
                <DownloadIcon className="h-3 w-3" />
                Download JSON
              </button>
              <button
                type="button"
                onClick={() => setReport(null)}
                aria-label="Dismiss report"
                className="btn-press btn-ghost p-1"
              >
                <CloseIcon className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          {reportRaw ? (
            <div className="surface-ide bg-[#0f1115] text-[#e4e4e7]">
              <pre className="font-mono-data max-h-64 overflow-auto p-3.5 text-[11.5px] leading-relaxed">
                {renderJsonNode(report)}
              </pre>
            </div>
          ) : (
            <dl className="grid grid-cols-1 divide-y divide-[#e4e4e7] sm:grid-cols-2 sm:gap-x-8 sm:px-4">
              {Object.entries(report.report).map(([k, v]) => {
                const text = typeof v === "object" && v !== null ? JSON.stringify(v) : String(v);
                return (
                  <div key={k} className="flex items-center justify-between gap-3 px-3.5 py-2.5 sm:px-0">
                    <dt className="text-[11.5px] font-medium text-[#52525b]">{formatLabel(k)}</dt>
                    <dd className="min-w-0 text-right">
                      {typeof v === "boolean" ? (
                        <Badge tone={v ? "green" : "red"} dot>{v ? "Verified" : "Failed"}</Badge>
                      ) : k === "external_calls" ? (
                        <Badge tone={Number(v) === 0 ? "green" : "red"} dot>{String(v)}</Badge>
                      ) : (
                        <span className="font-mono-data inline-block max-w-[240px] truncate text-[11.5px] font-medium text-[#09090b]" title={text}>
                          {text}
                        </span>
                      )}
                    </dd>
                  </div>
                );
              })}
            </dl>
          )}
        </section>
      )}

      {/* Filter bar + Expandable Events Table with Dark Carbon JSON expansion */}
      <section className="surface-card overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#e4e4e7] bg-[#fafafa] px-3.5 py-2">
          <div className="flex min-w-[200px] flex-1 items-center gap-2 rounded-md border border-[#e4e4e7] bg-white px-2.5 py-1 focus-within:border-[#09090b]">
            <SearchIcon className="h-3.5 w-3.5 shrink-0 text-[#71717a]" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filter events, actors, hashes..."
              className="w-full bg-transparent text-[12px] text-[#09090b] placeholder-[#71717a] outline-none"
            />
            {query && (
              <button type="button" onClick={() => setQuery("")} aria-label="Clear filter" className="text-[#71717a] hover:text-[#09090b]">
                <CloseIcon className="h-3 w-3" />
              </button>
            )}
          </div>
          <div className="inline-flex flex-wrap items-center gap-0.5 rounded-md border border-[#e4e4e7] bg-[#f4f4f5] p-0.5">
            {([
              { id: "all", label: "All", n: counts.all },
              { id: "ok", label: "OK", n: counts.ok },
              { id: "error", label: "Error", n: counts.error },
              { id: "logged", label: "Logged", n: counts.logged },
            ] as const).map((p) => (
              <button
                key={p.id}
                type="button"
                onClick={() => setFilter(p.id)}
                className={`btn-press inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium ${
                  filter === p.id
                    ? "bg-white text-[#09090b] shadow-[0_1px_2px_rgba(9,9,11,0.08)]"
                    : "text-[#52525b] hover:text-[#09090b]"
                }`}
              >
                <span>{p.label}</span>
                <span className="font-mono-data text-[#71717a]">{p.n}</span>
              </button>
            ))}
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-[12.5px]">
            <thead>
              <tr className="border-b border-[#e4e4e7] bg-[#fafafa] text-[10.5px] font-semibold uppercase tracking-wide text-[#71717a]">
                <th className="w-8 px-2.5 py-2" aria-label="Expand" />
                <th className="px-3.5 py-2">Event</th>
                <th className="px-3.5 py-2">Actor</th>
                <th className="px-3.5 py-2">Role</th>
                <th className="px-3.5 py-2">Decision</th>
                <th className="px-3.5 py-2 text-right">Hash</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#e4e4e7]">
              {filtered.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-10 text-center text-[12.5px] text-[#71717a]">
                    No matching audit events.
                  </td>
                </tr>
              ) : (
                filtered.map((r) => {
                  const key = `${r.eventHash || r.index}-${r.index}`;
                  const open = expandedKey === key;
                  return (
                    <Fragment key={key}>
                      <tr
                        onClick={() => setExpandedKey((p) => (p === key ? null : key))}
                        className={`cursor-pointer transition-colors ${open ? "bg-[#f4f4f5]" : "hover:bg-[#fafafa]"}`}
                      >
                        <td className="px-2.5 py-2.5 text-[#71717a]">
                          {open ? <ChevronUpIcon className="h-3.5 w-3.5 text-[#09090b]" /> : <ChevronDownIcon className="h-3.5 w-3.5" />}
                        </td>
                        <td className="px-3.5 py-2.5">
                          <div className="font-medium text-[#09090b]">{r.eventType}</div>
                          {r.detailTag && <div className="font-mono-data text-[10.5px] text-[#71717a]">{r.detailTag}</div>}
                        </td>
                        <td className="font-mono-data whitespace-nowrap px-3.5 py-2.5 text-[11.5px] text-[#27272a]">{r.actor}</td>
                        <td className="whitespace-nowrap px-3.5 py-2.5"><Badge tone="neutral">{r.role}</Badge></td>
                        <td className="whitespace-nowrap px-3.5 py-2.5">
                          <Badge tone={r.bucket === "ok" ? "green" : r.bucket === "error" ? "red" : "neutral"} dot>
                            {r.decision}
                          </Badge>
                        </td>
                        <td className="font-mono-data whitespace-nowrap px-3.5 py-2.5 text-right text-[11px] text-[#52525b]" title={r.eventHash}>
                          {r.eventHash ? `${r.eventHash.slice(0, 12)}…` : "—"}
                        </td>
                      </tr>
                      {open && (
                        <tr>
                          <td colSpan={6} className="surface-ide border-t border-[#27272a] bg-[#0f1115] p-0 text-[#e4e4e7]">
                            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#27272a] bg-[#161920] px-4 py-1.5 text-[11px]">
                              <div className="font-mono-data flex flex-wrap items-center gap-x-3 gap-y-1 text-[#a1a1aa]">
                                <span className="font-semibold text-white">#{r.seq}</span>
                                {r.timestamp && <span>{r.timestamp}</span>}
                                {r.prevHash && <span>prev <span className="text-[#d4d4d8]">{r.prevHash.slice(0, 12)}…</span></span>}
                                {r.eventHash && <span>hash <span className="text-[#86efac]">{r.eventHash.slice(0, 16)}…</span></span>}
                              </div>
                              <button
                                type="button"
                                onClick={(e) => { e.stopPropagation(); void copy(JSON.stringify(r.event, null, 2), `row-${key}`); }}
                                className="btn-press inline-flex items-center gap-1 rounded border border-[#27272a] bg-[#0f1115] px-2 py-0.5 text-[11px] text-[#e4e4e7] hover:border-[#52525b]"
                              >
                                {copiedKey === `row-${key}` ? <CheckIcon className="h-3 w-3 text-[#86efac]" /> : <CopyIcon className="h-3 w-3 text-[#a1a1aa]" />}
                                {copiedKey === `row-${key}` ? "Copied" : "Copy JSON"}
                              </button>
                            </div>
                            <pre className="font-mono-data max-h-56 overflow-auto px-4 py-3 text-[11.5px] leading-relaxed">
                              {renderJsonNode(r.payload)}
                            </pre>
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
