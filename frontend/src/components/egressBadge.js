export function createEgressBadge(status) {
  const badge = document.createElement("div");
  badge.className = "egress-badge";
  badge.setAttribute("role", "status");

  const dot = document.createElement("span");
  dot.className = "egress-badge__dot";
  badge.appendChild(dot);

  const label = document.createElement("span");
  label.className = "egress-badge__label";

  if (!status || typeof status !== "object") {
    label.textContent = "EGRESS: OFFLINE";
    badge.title = "Unable to reach local daemon network status endpoint";
    badge.appendChild(label);
    return badge;
  }

  const externalCalls = Number(status.external_calls ?? 0);
  const localCalls = Number(status.local_calls ?? status.local ?? 0);
  const blockedCalls = Number(status.blocked_calls ?? status.blocked ?? 0);

  if (externalCalls === 0) {
    badge.classList.add("egress-badge--safe");
    label.textContent = "EXTERNAL CALLS: 0 · AIR-GAPPED";
  } else {
    badge.classList.add("egress-badge--alert");
    label.textContent = `EGRESS ALERT: ${externalCalls}`;
  }

  badge.title = `external: ${externalCalls} | local: ${localCalls} | blocked: ${blockedCalls}`;
  badge.appendChild(label);

  const meta = document.createElement("span");
  meta.className = "egress-badge__meta";
  meta.textContent = `local: ${localCalls} · blocked: ${blockedCalls}`;
  badge.appendChild(meta);

  return badge;
}
