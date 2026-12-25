export function createModelChip(modelInfo) {
  const chip = document.createElement("div");
  chip.className = "model-chip";

  const dot = document.createElement("span");
  dot.className = "model-chip__dot";
  chip.appendChild(dot);

  if (!modelInfo || typeof modelInfo !== "object") {
    const empty = document.createElement("span");
    empty.className = "model-chip__role";
    empty.textContent = "model: unavailable";
    chip.appendChild(empty);
    return chip;
  }

  const profileId = modelInfo.profile_id || modelInfo.profile || "unknown";
  const active = modelInfo.active && typeof modelInfo.active === "object" ? modelInfo.active : {};
  const role = modelInfo.role || modelInfo.active_role || active.role || "idle";
  const modelId = modelInfo.model_id || modelInfo.active_model || active.model_id || "none";
  const swaps = Number(modelInfo.swaps ?? modelInfo.swap_count ?? 0);

  const profileEl = document.createElement("span");
  profileEl.className = "model-chip__profile";
  profileEl.textContent = String(profileId);
  chip.appendChild(profileEl);

  const sep1 = document.createElement("span");
  sep1.className = "model-chip__sep";
  sep1.textContent = "/";
  chip.appendChild(sep1);

  const roleEl = document.createElement("span");
  roleEl.className = "model-chip__role";
  roleEl.textContent = String(role);
  chip.appendChild(roleEl);

  const sep2 = document.createElement("span");
  sep2.className = "model-chip__sep";
  sep2.textContent = "·";
  chip.appendChild(sep2);

  const modelEl = document.createElement("span");
  modelEl.textContent = String(modelId);
  chip.appendChild(modelEl);

  const sep3 = document.createElement("span");
  sep3.className = "model-chip__sep";
  sep3.textContent = "·";
  chip.appendChild(sep3);

  const swapsEl = document.createElement("span");
  swapsEl.className = "model-chip__swaps";
  swapsEl.textContent = `swaps: ${swaps}`;
  chip.appendChild(swapsEl);

  chip.title = `Profile: ${profileId} | Role: ${role} | Model: ${modelId} | Swaps: ${swaps}`;
  return chip;
}
