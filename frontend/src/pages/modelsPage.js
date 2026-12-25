/**
 * Hardware & Models page for LocalCodex Sovereign Workbench.
 * Displays active hardware profile, swap policy, loaded heavy models, and registered models.
 */
import { getModels } from "../services/api.js";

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
 * Render the Models & Hardware Profile page.
 * @returns {HTMLElement}
 */
export function renderModelsPage() {
  const page = el("section", { className: "page models-page" });

  // Header
  const header = el("div", { className: "page-header" });
  const titleWrap = el("div");
  titleWrap.append(
    el("h1", { className: "page-title", text: "Models & Hardware Profile" }),
    el("p", {
      className: "muted-text",
      text: "Inspect active local inference backend, swap policy, resident heavy models, and registry.",
    }),
  );

  const refreshBtn = el("button", {
    className: "btn btn-secondary",
    text: "Refresh",
    attrs: { type: "button" },
  });
  header.append(titleWrap, refreshBtn);

  // Error banner
  const errorBox = el("div", {
    className: "alert alert-danger hidden",
    attrs: { role: "alert" },
  });

  // Profile summary card
  const summaryCard = el("div", { className: "card" });
  summaryCard.append(el("h2", { className: "card-title", text: "Active Profile" }));
  const statGrid = el("div", { className: "stat-grid" });

  const profileIdVal = el("span", { className: "mono", text: "—" });
  const backendVal = el("span", { className: "mono", text: "—" });
  const swapPolicyVal = el("span", { className: "mono", text: "—" });
  const swapCountVal = el("span", { className: "mono", text: "0" });

  function makeStat(label, valueNode) {
    const item = el("div", { className: "stat-item" });
    item.append(el("span", { className: "stat-label", text: label }), valueNode);
    return item;
  }

  statGrid.append(
    makeStat("profile_id", profileIdVal),
    makeStat("backend", backendVal),
    makeStat("swap_policy", swapPolicyVal),
    makeStat("swap_count", swapCountVal),
  );
  summaryCard.append(statGrid);

  // Loaded heavy models card
  const loadedCard = el("div", { className: "card" });
  loadedCard.append(
    el("h2", { className: "card-title", text: "Loaded Heavy Models" }),
  );
  const loadedList = el("div", { className: "pill-list" });
  loadedCard.append(loadedList);

  // Registered models card
  const registryCard = el("div", { className: "card table-card" });
  registryCard.append(
    el("h2", { className: "card-title", text: "Registered Models" }),
  );
  const tableScroll = el("div", { className: "table-scroll" });
  const table = el("table", { className: "data-table" });

  const thead = el("thead");
  const headRow = el("tr");
  for (const col of ["Model ID", "Role / Tier", "Backend", "Quant / Context", "Status"]) {
    headRow.append(el("th", { text: col }));
  }
  thead.append(headRow);
  const tbody = el("tbody");
  table.append(thead, tbody);
  tableScroll.append(table);
  registryCard.append(tableScroll);

  page.append(header, errorBox, summaryCard, loadedCard, registryCard);

  async function loadModels() {
    errorBox.textContent = "";
    errorBox.classList.add("hidden");
    refreshBtn.disabled = true;

    try {
      const data = await getModels();
      profileIdVal.textContent = data.profile_id || "—";
      backendVal.textContent = data.backend || "—";
      swapPolicyVal.textContent = data.swap_policy || "—";
      swapCountVal.textContent = String(
        data.swap_count !== undefined ? data.swap_count : 0,
      );

      // Loaded heavy models
      loadedList.replaceChildren();
      const loaded = Array.isArray(data.loaded_heavy_models)
        ? data.loaded_heavy_models
        : [];
      if (loaded.length === 0) {
        loadedList.append(
          el("span", {
            className: "muted-text small-text",
            text: "No heavy models currently resident in VRAM/unified memory.",
          }),
        );
      } else {
        for (const m of loaded) {
          const label = typeof m === "string" ? m : m.id || m.name || JSON.stringify(m);
          loadedList.append(
            el("span", { className: "badge badge-info mono", text: label }),
          );
        }
      }

      // Registered models
      tbody.replaceChildren();
      const models = Array.isArray(data.models) ? data.models : [];
      if (models.length === 0) {
        const emptyRow = el("tr");
        emptyRow.append(
          el("td", {
            className: "muted-text",
            text: "No models registered in this profile.",
            attrs: { colspan: "5" },
          }),
        );
        tbody.append(emptyRow);
      } else {
        for (const m of models) {
          const tr = el("tr");
          const modelId = typeof m === "string" ? m : m.id || m.name || "unknown";
          const role =
            typeof m === "object" && m
              ? m.role || m.tier || (m.heavy ? "heavy" : "light")
              : "—";
          const backend =
            typeof m === "object" && m ? m.backend || data.backend || "—" : "—";
          const meta =
            typeof m === "object" && m
              ? [m.quantization || m.quant, m.context_window || m.ctx]
                  .filter(Boolean)
                  .join(" / ") || "—"
              : "—";
          const isLoaded =
            (typeof m === "object" && m && m.loaded) ||
            loaded.includes(modelId);

          const statusCell = el("td");
          statusCell.append(
            el("span", {
              className: isLoaded ? "badge badge-success" : "badge",
              text: isLoaded ? "LOADED" : "AVAILABLE",
            }),
          );

          tr.append(
            el("td", { className: "mono", text: modelId }),
            el("td", { text: role }),
            el("td", { className: "mono", text: backend }),
            el("td", { className: "mono small-text", text: meta }),
            statusCell,
          );
          tbody.append(tr);
        }
      }
    } catch (err) {
      errorBox.textContent = `Failed to load models: ${
        err && err.message ? err.message : "unknown error"
      }`;
      errorBox.classList.remove("hidden");
    } finally {
      refreshBtn.disabled = false;
    }
  }

  refreshBtn.addEventListener("click", loadModels);
  loadModels();
  return page;
}
