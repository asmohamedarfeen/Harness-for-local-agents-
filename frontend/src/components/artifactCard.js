export function createArtifactCard({ worker, status, qaVerified, artifactPath, sha256 }) {
  const card = document.createElement("div");
  card.className = "artifact-card";

  const header = document.createElement("div");
  header.className = "artifact-card__header";

  const workerEl = document.createElement("span");
  workerEl.className = "artifact-card__worker";
  workerEl.textContent = worker ? String(worker) : "worker";
  header.appendChild(workerEl);

  const badges = document.createElement("div");
  badges.className = "artifact-card__badges";

  const statusPill = document.createElement("span");
  statusPill.className = "status-pill";
  statusPill.textContent = status ? String(status) : "unknown";
  badges.appendChild(statusPill);

  const qaBadge = document.createElement("span");
  qaBadge.className = `qa-badge ${qaVerified ? "qa-badge--ok" : "qa-badge--pending"}`;
  qaBadge.textContent = qaVerified ? "QA VERIFIED" : "QA PENDING";
  badges.appendChild(qaBadge);

  header.appendChild(badges);
  card.appendChild(header);

  if (artifactPath) {
    const pathEl = document.createElement("div");
    pathEl.className = "artifact-card__path";
    pathEl.textContent = String(artifactPath);
    card.appendChild(pathEl);
  }

  const hashBox = document.createElement("div");
  hashBox.className = "artifact-card__hash";

  const hashLabel = document.createElement("span");
  hashLabel.className = "artifact-card__hash-label";
  hashLabel.textContent = "SHA-256";
  hashBox.appendChild(hashLabel);

  const hashValue = document.createElement("span");
  hashValue.textContent = sha256 ? String(sha256) : "unavailable";
  hashBox.appendChild(hashValue);

  card.appendChild(hashBox);
  return card;
}
