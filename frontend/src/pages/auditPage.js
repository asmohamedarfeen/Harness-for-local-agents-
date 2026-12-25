/**
 * Audit Ledger page for LocalCodex Sovereign Workbench.
 * Displays hash-chain integrity status, events table, and client-side JSONL export.
 */
import { getAuditEvents } from "../services/api.js";

/**
 * Helper to create a DOM element safely.
 * @param {string} tag
 * @param {object} [opts]
 * @returns {HTMLElement}
 */
function el(tag, opts = {}) {
  const node = document.createElement(tag);
  if (opts.className) {
    node.className = opts.className;
  }
  if (opts.text !== undefined) {
    node.textContent = String(opts.text);
  }
  if (opts.attrs) {
    for (const [k, v] of Object.entries(opts.attrs)) {
      if (v !== undefined && v !== null) {
        node.setAttribute(k, String(v));
      }
    }
  }
  return node;
}

/**
 * Export audit events as a client-side JSONL file download.
 * @param {Array<object>} events
 */
function downloadJsonl(events) {
  const lines = events.map((entry) => JSON.stringify(entry)).join("\n");
  const blob = new Blob([lines ? `${lines}\n` : ""], {
    type: "application/x-ndjson;charset=utf-8",
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `localcodex-audit-${Date.now()}.jsonl`;
  document.body.append(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

/**
 * Render the Audit Ledger page.
 * @param {object} params
 * @param {object} params.session Current authenticated session ({ username, role, token }).
 * @returns {HTMLElement}
 */
export function renderAuditPage({ session }) {
  const token = session && session.token ? session.token : "";
  let cachedEvents = [];

  const page = el("section", { className: "page audit-page" });

  // Header
  const header = el("div", { className: "page-header" });
  const titleWrap = el("div");
  titleWrap.append(
    el("h1", { className: "page-title", text: "Audit Ledger" }),
    el("p", {
      className: "muted-text",
      text: "Append-only SHA-256 hash-chained audit trail of operator actions and task executions.",
    }),
  );

  const actions = el("div", { className: "btn-group" });
  const refreshBtn = el("button", {
    className: "btn btn-secondary",
    text: "Refresh",
    attrs: { type: "button" },
  });
  const exportBtn = el("button", {
    className: "btn btn-primary",
    text: "Export JSONL",
    attrs: { type: "button", disabled: "true" },
  });
  actions.append(refreshBtn, exportBtn);
  header.append(titleWrap, actions);

  // Integrity banner
  const banner = el("div", { className: "card audit-banner" });
  const statusPill = el("span", {
    className: "badge",
    text: "LOADING...",
  });
  const headHashEl = el("code", { className: "mono", text: "—" });
  const countEl = el("span", { className: "mono", text: "0" });

  const metaGrid = el("div", { className: "stat-grid" });

  const statusStat = el("div", { className: "stat-item" });
  statusStat.append(
    el("span", { className: "stat-label", text: "Integrity Status" }),
    statusPill,
  );

  const countStat = el("div", { className: "stat-item" });
  countStat.append(
    el("span", { className: "stat-label", text: "Total Events" }),
    countEl,
  );

  const hashStat = el("div", { className: "stat-item stat-item-wide" });
  hashStat.append(
    el("span", { className: "stat-label", text: "Chain Head Hash" }),
    headHashEl,
  );

  metaGrid.append(statusStat, countStat, hashStat);
  banner.append(metaGrid);

  // Error / 403 alert box
  const alertBox = el("div", {
    className: "alert alert-danger hidden",
    attrs: { role: "alert" },
  });

  // Table card
  const tableCard = el("div", { className: "card table-card" });
  const tableScroll = el("div", { className: "table-scroll" });
  const table = el("table", { className: "data-table" });

  const thead = el("thead");
  const headRow = el("tr");
  for (const col of ["#", "Timestamp", "Actor", "Action / Event", "Hash", "Details"]) {
    headRow.append(el("th", { text: col }));
  }
  thead.append(headRow);

  const tbody = el("tbody");
  table.append(thead, tbody);
  tableScroll.append(table);
  tableCard.append(tableScroll);

  page.append(header, banner, alertBox, tableCard);

  function renderTableRows(events) {
    tbody.replaceChildren();
    if (events.length === 0) {
      const emptyRow = el("tr");
      const td = el("td", {
        className: "muted-text",
        text: "No audit records available.",
        attrs: { colspan: "6" },
      });
      emptyRow.append(td);
      tbody.append(emptyRow);
      return;
    }

    events.forEach((evt, index) => {
      const tr = el("tr");
      tr.append(
        el("td", { className: "mono", text: evt.seq !== undefined ? evt.seq : index + 1 }),
        el("td", {
          className: "mono small-text",
          text: evt.timestamp || evt.ts || evt.created_at || "—",
        }),
        el("td", { text: evt.actor || evt.username || evt.role || "system" }),
        el("td", {
          text: evt.action || evt.event_type || evt.type || "event",
        }),
        el("td", {
          className: "mono small-text",
          text: String(evt.hash || evt.entry_hash || "—").slice(0, 16),
        }),
        el("td", {
          className: "small-text mono",
          text:
            typeof evt.details === "string"
              ? evt.details
              : JSON.stringify(evt.details || evt.payload || {}),
        }),
      );
      tbody.append(tr);
    });
  }

  async function loadAudit() {
    alertBox.textContent = "";
    alertBox.classList.add("hidden");
    refreshBtn.disabled = true;
    statusPill.textContent = "CHECKING...";
    statusPill.className = "badge";

    try {
      const data = await getAuditEvents(token);
      const events = Array.isArray(data.events)
        ? data.events
        : Array.isArray(data)
          ? data
          : [];
      cachedEvents = events;
      exportBtn.disabled = events.length === 0;

      const chainValid =
        data.chain_valid !== undefined
          ? Boolean(data.chain_valid)
          : data.valid !== undefined
            ? Boolean(data.valid)
            : true;

      if (chainValid) {
        statusPill.textContent = "CHAIN VALID";
        statusPill.className = "badge badge-success badge-emerald";
      } else {
        statusPill.textContent = "TAMPERED";
        statusPill.className = "badge badge-danger badge-crimson";
      }

      headHashEl.textContent = data.head_hash || "—";
      countEl.textContent = String(
        data.count !== undefined ? data.count : events.length,
      );
      renderTableRows(events);
    } catch (err) {
      cachedEvents = [];
      exportBtn.disabled = true;
      renderTableRows([]);

      const isForbidden =
        (err && err.status === 403) ||
        (err && typeof err.message === "string" && err.message.includes("403"));

      if (isForbidden) {
        statusPill.textContent = "RESTRICTED (403)";
        statusPill.className = "badge badge-warning";
        alertBox.textContent =
          "403 Forbidden: Access to the hash-chained audit ledger requires the admin or reviewer role.";
      } else {
        statusPill.textContent = "ERROR";
        statusPill.className = "badge badge-danger";
        alertBox.textContent = `Failed to load audit events: ${
          err && err.message ? err.message : "unknown error"
        }`;
      }
      alertBox.classList.remove("hidden");
    } finally {
      refreshBtn.disabled = false;
    }
  }

  refreshBtn.addEventListener("click", loadAudit);
  exportBtn.addEventListener("click", () => {
    if (cachedEvents.length > 0) {
      downloadJsonl(cachedEvents);
    }
  });

  loadAudit();
  return page;
}
