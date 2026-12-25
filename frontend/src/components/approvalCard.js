export function createApprovalCard({ taskId, role, modelId, onDecision }) {
  const card = document.createElement("div");
  card.className = "approval-card";
  card.setAttribute("role", "region");
  card.setAttribute("aria-label", "Pending approval");

  const header = document.createElement("div");
  header.className = "approval-card__header";

  const title = document.createElement("span");
  title.className = "approval-card__title";
  title.textContent = "Approval Required";
  header.appendChild(title);

  const taskTag = document.createElement("span");
  taskTag.className = "status-pill";
  taskTag.textContent = taskId ? `task: ${taskId}` : "pending";
  header.appendChild(taskTag);
  card.appendChild(header);

  const body = document.createElement("div");
  body.className = "approval-card__body";

  const desc = document.createElement("div");
  desc.textContent = "Confirm execution of this local model action before proceeding.";
  body.appendChild(desc);

  const meta = document.createElement("div");
  meta.className = "approval-card__meta";
  meta.textContent = `role: ${role || "unknown"} · model: ${modelId || "unknown"}`;
  body.appendChild(meta);
  card.appendChild(body);

  const actions = document.createElement("div");
  actions.className = "approval-card__actions";

  const approveBtn = document.createElement("button");
  approveBtn.type = "button";
  approveBtn.className = "btn btn--approve";
  approveBtn.textContent = "Approve";

  const rejectBtn = document.createElement("button");
  rejectBtn.type = "button";
  rejectBtn.className = "btn btn--reject";
  rejectBtn.textContent = "Reject";

  function handle(approved) {
    approveBtn.disabled = true;
    rejectBtn.disabled = true;
    if (typeof onDecision === "function") {
      onDecision(approved);
    }
  }

  approveBtn.addEventListener("click", () => handle(true));
  rejectBtn.addEventListener("click", () => handle(false));

  actions.appendChild(approveBtn);
  actions.appendChild(rejectBtn);
  card.appendChild(actions);

  return card;
}
