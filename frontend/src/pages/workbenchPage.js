/**
 * Workbench page for LocalCodex Sovereign Workbench.
 * Hosts the Task Composer, Approval & Event Stream panel, and Specialist Worker Quick-Panel.
 */
import { createApprovalCard } from "../components/approvalCard.js";
import { createArtifactCard } from "../components/artifactCard.js";
import {
  approveTask,
  createTask,
  getTaskEvents,
  runWorker,
} from "../services/api.js";

const TASK_MODES = [
  { value: "request_review", label: "Request Review (Human Approval Gate)" },
  { value: "plan", label: "Plan Only (Read-Only Analysis)" },
  { value: "sandbox_auto", label: "Sandbox Auto (Isolated Execution)" },
];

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
 * Format an ISO or numeric timestamp concisely.
 * @param {string|number|undefined} raw
 * @returns {string}
 */
function formatTimestamp(raw) {
  if (!raw) {
    return new Date().toLocaleTimeString();
  }
  try {
    const dt = new Date(raw);
    if (Number.isNaN(dt.getTime())) {
      return String(raw);
    }
    return dt.toLocaleTimeString();
  } catch {
    return String(raw);
  }
}

/**
 * Safely stringify JSON payload.
 * @param {any} value
 * @returns {string}
 */
function safeJson(value) {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

/**
 * Build a single typed stream-json event row.
 * @param {object} evt
 * @returns {HTMLElement}
 */
function createEventRow(evt) {
  const row = el("div", { className: "event-row" });

  const meta = el("div", { className: "event-meta" });
  const eventType = evt.type || evt.event_type || evt.event || "event";
  const badgeClass =
    eventType === "egress_snapshot"
      ? "badge badge-success"
      : eventType === "model_selected"
        ? "badge badge-info"
        : eventType.includes("error") || eventType.includes("denied")
          ? "badge badge-danger"
          : eventType.includes("pending") || eventType.includes("approval")
            ? "badge badge-warning"
            : "badge";

  meta.append(
    el("span", { className: badgeClass, text: eventType }),
    el("span", {
      className: "event-time mono muted-text",
      text: formatTimestamp(evt.timestamp || evt.ts || evt.created_at),
    }),
  );

  const payload = el("pre", {
    className: "code-block event-payload mono",
    text: safeJson(evt.payload !== undefined ? evt.payload : evt),
  });

  row.append(meta, payload);
  return row;
}

/**
 * Render the main LocalCodex Workbench page.
 * @param {object} params
 * @param {object} params.session Current authenticated session ({ username, role, token }).
 * @param {function(object): void} [params.onTaskStateChange] Optional callback when task state changes.
 * @returns {HTMLElement}
 */
export function renderWorkbenchPage({ session, onTaskStateChange }) {
  const isReviewer = session && session.role === "reviewer";
  const token = session && session.token ? session.token : "";

  const page = el("section", { className: "page workbench-page" });

  // Header
  const header = el("div", { className: "page-header" });
  const titleWrap = el("div");
  titleWrap.append(
    el("h1", { className: "page-title", text: "Agent Workbench" }),
    el("p", {
      className: "muted-text",
      text: "Submit local engineering tasks, inspect typed stream-json events, and run specialist workers.",
    }),
  );
  if (isReviewer) {
    header.append(
      titleWrap,
      el("span", {
        className: "badge badge-warning",
        text: "READ-ONLY REVIEWER MODE",
      }),
    );
  } else {
    header.append(titleWrap);
  }
  page.append(header);

  const grid = el("div", { className: "workbench-grid" });

  // --- Left column: Task Composer + Worker Quick-Panel ---
  const leftCol = el("div", { className: "workbench-col" });

  // 1. Task Composer Card
  const composerCard = el("div", { className: "card" });
  composerCard.append(el("h2", { className: "card-title", text: "Task Composer" }));

  const composerForm = el("form", { className: "form-stack" });

  const promptGroup = el("div", { className: "form-group" });
  promptGroup.append(
    el("label", {
      className: "form-label",
      text: "Engineering Prompt",
      attrs: { for: "task-prompt" },
    }),
  );
  const promptInput = el("textarea", {
    className: "form-textarea",
    attrs: {
      id: "task-prompt",
      rows: "4",
      placeholder:
        "e.g. Inspect crude unit P&ID valve relief setpoints and cross-check SOP-402...",
    },
  });
  if (isReviewer) {
    promptInput.disabled = true;
  }
  promptGroup.append(promptInput);

  const modeGroup = el("div", { className: "form-group" });
  modeGroup.append(
    el("label", {
      className: "form-label",
      text: "Execution Mode",
      attrs: { for: "task-mode" },
    }),
  );
  const modeSelect = el("select", {
    className: "form-select",
    attrs: { id: "task-mode" },
  });
  for (const m of TASK_MODES) {
    modeSelect.append(el("option", { text: m.label, attrs: { value: m.value } }));
  }
  if (isReviewer) {
    modeSelect.disabled = true;
  }
  modeGroup.append(modeSelect);

  const mediaWrap = el("label", { className: "checkbox-row" });
  const mediaCheckbox = el("input", {
    attrs: { id: "task-has-media", type: "checkbox" },
  });
  if (isReviewer) {
    mediaCheckbox.disabled = true;
  }
  mediaWrap.append(
    mediaCheckbox,
    el("span", { text: "Has Image / Scanned PDF / P&ID" }),
  );

  const composerError = el("div", {
    className: "alert alert-danger hidden",
    attrs: { role: "alert" },
  });

  const runTaskBtn = el("button", {
    className: "btn btn-primary",
    text: "Run Task",
    attrs: { type: "submit" },
  });
  if (isReviewer) {
    runTaskBtn.disabled = true;
    runTaskBtn.title = "Reviewers cannot submit mutating tasks.";
  }

  composerForm.append(
    promptGroup,
    modeGroup,
    mediaWrap,
    composerError,
    runTaskBtn,
  );
  composerCard.append(composerForm);

  // 2. Specialist Worker Quick-Panel
  const workerCard = el("div", { className: "card" });
  workerCard.append(
    el("h2", { className: "card-title", text: "Specialist Worker Quick-Panel" }),
    el("p", {
      className: "muted-text small-text",
      text: "Invoke deterministic on-premise workers directly via POST /api/workers/run.",
    }),
  );

  const workerActions = el("div", { className: "btn-group" });
  const workerError = el("div", {
    className: "alert alert-danger hidden",
    attrs: { role: "alert" },
  });
  const workerResultArea = el("div", { className: "worker-results" });

  const workerSpecs = [
    {
      label: "Plan P&ID Tiles",
      worker: "ocr",
      action: "plan_pid_tiles",
      payload: { width: 3000, height: 2000, tile_size: 1024, overlap: 128 },
    },
    {
      label: "Hybrid SOP Search",
      worker: "rag",
      action: "hybrid_search",
      payload: { query: "relief valve inspection procedure SOP", top_k: 5 },
    },
    {
      label: "Run Calc Sandbox",
      worker: "sandbox",
      action: "run_calc",
      payload: {
        expression: "(initial_mm - current_mm) / years_in_service",
        variables: { initial_mm: 12.5, current_mm: 10.9, years_in_service: 4 },
        unit: "mm/year",
      },
    },
  ];

  async function invokeQuickWorker(spec, btn) {
    workerError.textContent = "";
    workerError.classList.add("hidden");
    const origText = btn.textContent;
    btn.disabled = true;
    btn.textContent = "Running...";

    try {
      const result = await runWorker(
        {
          worker: spec.worker,
          action: spec.action,
          payload: spec.payload,
        },
        token,
      );

      workerResultArea.replaceChildren();
      const artifact = createArtifactCard({
        title: `${spec.label} (${spec.worker}/${spec.action})`,
        type: spec.worker,
        status: result && result.status ? result.status : "completed",
        summary:
          (result && (result.summary || result.message)) ||
          "Specialist worker completed cleanly.",
        metadata: result && result.metadata ? result.metadata : spec.payload,
        data: result,
      });
      if (artifact instanceof Node) {
        workerResultArea.append(artifact);
      }

      const rawPre = el("pre", {
        className: "code-block mono",
        text: safeJson(result),
      });
      workerResultArea.append(rawPre);
    } catch (err) {
      workerError.textContent = `Worker ${spec.worker}/${spec.action} failed: ${
        err && err.message ? err.message : "unknown error"
      }`;
      workerError.classList.remove("hidden");
    } finally {
      btn.disabled = isReviewer;
      btn.textContent = origText;
    }
  }

  for (const spec of workerSpecs) {
    const btn = el("button", {
      className: "btn btn-secondary",
      text: spec.label,
      attrs: { type: "button" },
    });
    if (isReviewer) {
      btn.disabled = true;
      btn.title = "Reviewers cannot execute workers.";
    }
    btn.addEventListener("click", () => invokeQuickWorker(spec, btn));
    workerActions.append(btn);
  }

  workerCard.append(workerActions, workerError, workerResultArea);
  leftCol.append(composerCard, workerCard);

  // --- Right column: Approval & Event Stream Panel ---
  const rightCol = el("div", { className: "workbench-col" });
  const streamCard = el("div", { className: "card" });

  const streamHeader = el("div", { className: "card-header-row" });
  streamHeader.append(
    el("h2", { className: "card-title", text: "Approval & Event Stream" }),
  );
  const taskStatusBadge = el("span", {
    className: "badge",
    text: "IDLE",
  });
  streamHeader.append(taskStatusBadge);

  const approvalSlot = el("div", { className: "approval-slot" });
  const eventList = el("div", { className: "event-stream" });
  eventList.append(
    el("p", {
      className: "muted-text small-text",
      text: "No events yet. Run a task to inspect typed stream-json telemetry.",
    }),
  );

  streamCard.append(streamHeader, approvalSlot, eventList);
  rightCol.append(streamCard);

  grid.append(leftCol, rightCol);
  page.append(grid);

  function notifyTaskState(task) {
    if (typeof onTaskStateChange === "function") {
      onTaskStateChange(task);
    }
  }

  function renderEvents(events) {
    eventList.replaceChildren();
    const list = Array.isArray(events) ? events : [];
    if (list.length === 0) {
      eventList.append(
        el("p", {
          className: "muted-text small-text",
          text: "Task created; waiting for stream-json events.",
        }),
      );
      return;
    }
    for (const evt of list) {
      eventList.append(createEventRow(evt));
    }
  }

  function setStatusBadge(status) {
    const upper = String(status || "unknown").toUpperCase();
    taskStatusBadge.textContent = upper;
    taskStatusBadge.className = "badge";
    if (upper.includes("PEND") || upper.includes("REVIEW")) {
      taskStatusBadge.classList.add("badge-warning");
    } else if (upper.includes("COMPLET") || upper.includes("APPROV")) {
      taskStatusBadge.classList.add("badge-success");
    } else if (upper.includes("DEN") || upper.includes("FAIL")) {
      taskStatusBadge.classList.add("badge-danger");
    } else {
      taskStatusBadge.classList.add("badge-info");
    }
  }

  function renderApprovalIfNeeded(task) {
    approvalSlot.replaceChildren();
    const status = String(task && task.status ? task.status : "").toLowerCase();
    const isPending =
      status.includes("pending") || status === "awaiting_approval";
    if (!isPending) {
      return;
    }

    const card = createApprovalCard({
      task,
      disabled: isReviewer,
      onApprove: async (note) => {
        const taskId = task.id || task.task_id;
        const updated = await approveTask(taskId, "approve", note, token);
        const nextStatus = (updated && updated.status) || "approved";
        setStatusBadge(nextStatus);
        approvalSlot.replaceChildren();
        const eventsData = await getTaskEvents(taskId, token);
        renderEvents(eventsData.events || eventsData);
        notifyTaskState(updated || { ...task, status: nextStatus });
      },
      onDeny: async (note) => {
        const taskId = task.id || task.task_id;
        const updated = await approveTask(taskId, "deny", note, token);
        const nextStatus = (updated && updated.status) || "denied";
        setStatusBadge(nextStatus);
        approvalSlot.replaceChildren();
        const eventsData = await getTaskEvents(taskId, token);
        renderEvents(eventsData.events || eventsData);
        notifyTaskState(updated || { ...task, status: nextStatus });
      },
    });
    if (card instanceof Node) {
      approvalSlot.append(card);
    }
  }

  composerForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    composerError.textContent = "";
    composerError.classList.add("hidden");

    const prompt = promptInput.value.trim();
    if (!prompt) {
      composerError.textContent = "Please enter a prompt before running a task.";
      composerError.classList.remove("hidden");
      promptInput.focus();
      return;
    }

    runTaskBtn.disabled = true;
    runTaskBtn.textContent = "Running...";

    try {
      const task = await createTask(
        {
          prompt,
          mode: modeSelect.value,
          has_media: Boolean(mediaCheckbox.checked),
        },
        token,
      );

      const taskId = task.id || task.task_id;
      setStatusBadge(task.status || "running");
      notifyTaskState(task);
      renderApprovalIfNeeded(task);

      if (taskId) {
        const eventsData = await getTaskEvents(taskId, token);
        renderEvents(eventsData.events || eventsData);
      } else if (Array.isArray(task.events)) {
        renderEvents(task.events);
      }
    } catch (err) {
      composerError.textContent = `Task failed: ${
        err && err.message ? err.message : "unknown error"
      }`;
      composerError.classList.remove("hidden");
      setStatusBadge("error");
    } finally {
      runTaskBtn.disabled = isReviewer;
      runTaskBtn.textContent = "Run Task";
    }
  });

  return page;
}
