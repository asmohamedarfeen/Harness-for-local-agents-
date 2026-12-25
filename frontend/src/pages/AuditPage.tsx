import { useCallback, useEffect, useMemo, useState } from "react";
import { Badge } from "../components/Badge";
import { DownloadIcon, RefreshIcon, SearchIcon } from "../components/Icons";
import { getAuditEvents, getComplianceReport } from "../services/api";
import type { AuditEvent, AuditResponse, Session } from "../types/api";

interface AuditPageProps {
  session: Session;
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

export function AuditPage({ session }: AuditPageProps) {
  const [data, setData] = useState<AuditResponse | null>(null);
  const [report, setReport] = useState<{
    report: Record<string, unknown>;
    report_sha256: string;
  } | null>(null);
  const [query, setQuery] = useState("");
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

  const filteredEvents = useMemo(() => {
    const events = data?.events ?? [];
    const q = query.trim().toLowerCase();
    if (!q) return events;
    return events.filter((e) => JSON.stringify(e).toLowerCase().includes(q));
  }, [data, query]);

  return (
    <div className="space-y-10">
      <header className="animate-enter flex flex-wrap items-end justify-between gap-4">
        <div className="space-y-2">
          <h1 className="font-editorial text-[34px] text-[#111111]">
            Audit Ledger
          </h1>
          <p className="text-[14px] text-[#787774]">
            Append-only SHA-256 hash-chained record of local operator actions.
          </p>
        </div>

        <div className="flex items-center gap-2">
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
          className="rounded-lg border border-[#f4d4d4] bg-[#fdebeb] px-4 py-3 text-[13px] text-[#9f2f2d]"
        >
          {error}
        </div>
      )}

      {report && (
        <section className="surface-card space-y-4 p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone="green">Sovereignty Verified</Badge>
              <span className="font-mono-data text-[12px] text-[#111111]">
                sha256 {report.report_sha256.slice(0, 16)}...
              </span>
            </div>
            <div className="flex items-center gap-2">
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
          <pre className="font-mono-data overflow-x-auto rounded-md bg-[#f4f3ef] p-4 text-[12px] leading-relaxed text-[#2f3437]">
            {JSON.stringify(report.report, null, 2)}
          </pre>
        </section>
      )}

      {/* Integrity Banner */}
      <section className="surface-card animate-enter stagger-1 grid grid-cols-1 divide-y divide-[#eaeaea] sm:grid-cols-3 sm:divide-x sm:divide-y-0">
        <div className="p-5">
          <div className="text-[11px] uppercase tracking-[0.06em] text-[#9b9a97]">
            Chain Integrity
          </div>
          <div className="mt-2">
            <Badge
              tone={
                data
                  ? data.valid
                    ? "green"
                    : "red"
                  : error
                    ? "yellow"
                    : "neutral"
              }
            >
              {data
                ? data.valid
                  ? "Verified"
                  : "Integrity Error"
                : error
                  ? "Restricted"
                  : "Loading"}
            </Badge>
          </div>
        </div>
        <div className="p-5">
          <div className="text-[11px] uppercase tracking-[0.06em] text-[#9b9a97]">
            Total Events
          </div>
          <div className="font-mono-data mt-1.5 text-[18px] font-medium text-[#111111]">
            {data?.count ?? 0}
          </div>
        </div>
        <div className="p-5">
          <div className="text-[11px] uppercase tracking-[0.06em] text-[#9b9a97]">
            Head Hash
          </div>
          <div
            className="font-mono-data mt-1.5 truncate text-[12px] text-[#2f3437]"
            title={data?.head_hash}
          >
            {data?.head_hash ? `${data.head_hash.slice(0, 20)}...` : "—"}
          </div>
        </div>
      </section>

      {/* Search + Ledger Table */}
      <section className="surface-card animate-enter stagger-2 overflow-hidden">
        <div className="flex items-center gap-2.5 border-b border-[#eaeaea] px-4 py-3">
          <SearchIcon className="h-4 w-4 text-[#9b9a97]" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter audit events by actor, action, or hash..."
            className="w-full bg-transparent text-[13px] text-[#111111] placeholder-[#9b9a97] outline-none"
          />
        </div>

        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-[13px]">
            <thead>
              <tr className="border-b border-[#eaeaea] bg-[#fbfbfa] text-[11px] uppercase tracking-[0.06em] text-[#9b9a97]">
                <th className="px-4 py-2.5 font-medium">Event</th>
                <th className="px-4 py-2.5 font-medium">Actor</th>
                <th className="px-4 py-2.5 font-medium">Role</th>
                <th className="px-4 py-2.5 font-medium">Decision</th>
                <th className="px-4 py-2.5 font-medium">Hash</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#eaeaea]">
              {filteredEvents.length === 0 ? (
                <tr>
                  <td
                    colSpan={5}
                    className="px-4 py-12 text-center text-[13px] text-[#9b9a97]"
                  >
                    No audit events recorded yet. Run a task or worker to append
                    to the hash chain.
                  </td>
                </tr>
              ) : (
                filteredEvents.map((evt, idx) => {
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
                    evt.decision ||
                      parsedPayload.status ||
                      parsedPayload.policy_rule ||
                      "logged",
                  );
                  const detailTag = parsedPayload.worker
                    ? `${String(parsedPayload.worker)}:${String(parsedPayload.action || "")}`
                    : parsedPayload.model_id
                      ? String(parsedPayload.model_id)
                      : "";
                  const eventHash = String(evt.event_hash || evt.hash || "");

                  return (
                    <tr
                      key={`${eventHash || idx}-${idx}`}
                      className="hover:bg-[#fbfbfa]"
                    >
                      <td className="px-4 py-3">
                        <div className="font-medium text-[#111111]">
                          {String(evt.event_type || evt.action || "event")}
                        </div>
                        {detailTag && (
                          <div className="font-mono-data text-[11px] text-[#9b9a97]">
                            {detailTag}
                          </div>
                        )}
                      </td>
                      <td className="font-mono-data px-4 py-3 text-[12px] text-[#2f3437]">
                        {actor}
                      </td>
                      <td className="px-4 py-3">
                        <Badge tone="neutral">{role}</Badge>
                      </td>
                      <td className="px-4 py-3">
                        <Badge
                          tone={
                            decision === "ok" ||
                            decision === "allow" ||
                            decision === "approved"
                              ? "green"
                              : decision === "error" || decision === "deny"
                                ? "red"
                                : "neutral"
                          }
                        >
                          {decision}
                        </Badge>
                      </td>
                      <td
                        className="font-mono-data px-4 py-3 text-[11px] text-[#787774]"
                        title={eventHash}
                      >
                        {eventHash ? `${eventHash.slice(0, 14)}...` : "—"}
                      </td>
                    </tr>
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
