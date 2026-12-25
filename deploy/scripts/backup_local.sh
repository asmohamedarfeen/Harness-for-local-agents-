#!/usr/bin/env bash
# LocalCodex (MRPL PS 26117) — Offline Local Backup Script
#
# Creates a timestamped tar.gz archive and SHA-256 manifest of sovereign
# local assets (`docs/`, `config/`, `contracts/`, plus optional `artifacts/`
# and `audit/` directories when present). Zero network commands.
#
# Usage:
#   ./deploy/scripts/backup_local.sh [backup_output_dir]

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
BACKUP_DIR="${1:-${REPO_ROOT}/backups}"
TIMESTAMP="$(date -u +"%Y%m%dT%H%M%SZ")"
ARCHIVE_NAME="localcodex-backup-${TIMESTAMP}.tar.gz"
ARCHIVE_PATH="${BACKUP_DIR}/${ARCHIVE_NAME}"
MANIFEST_PATH="${BACKUP_DIR}/localcodex-backup-${TIMESTAMP}.sha256"

compute_sha256() {
  local target_file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "${target_file}"
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "${target_file}"
  else
    echo "ERROR: Neither sha256sum nor shasum is available." >&2
    exit 1
  fi
}

mkdir -p "${BACKUP_DIR}"

TARGETS=()
for rel_dir in docs config contracts artifacts audit; do
  if [[ -d "${REPO_ROOT}/${rel_dir}" ]]; then
    TARGETS+=("${rel_dir}")
  fi
done

if [[ ${#TARGETS[@]} -eq 0 ]]; then
  echo "ERROR: No target directories found under ${REPO_ROOT}." >&2
  exit 1
fi

echo "Creating offline backup archive: ${ARCHIVE_PATH}"
echo "Included directories: ${TARGETS[*]}"

tar -czf "${ARCHIVE_PATH}" -C "${REPO_ROOT}" "${TARGETS[@]}"

(
  cd "${BACKUP_DIR}"
  compute_sha256 "${ARCHIVE_NAME}" > "${MANIFEST_PATH}"
)

echo "Archive created:  ${ARCHIVE_PATH}"
echo "SHA-256 manifest: ${MANIFEST_PATH}"
cat "${MANIFEST_PATH}"
