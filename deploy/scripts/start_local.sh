#!/usr/bin/env bash
# LocalCodex (MRPL PS 26117) — Native macOS Apple Silicon Metal Launcher
#
# Defaults HARDWARE_PROFILE to `metal-24gb` on Darwin/arm64, exports offline &
# Ollama Metal tuning environment variables, checks local Ollama at
# `http://127.0.0.1:11434/api/tags`, locates `lc-server`, and launches it.
#
# Usage:
#   ./deploy/scripts/start_local.sh [--profile <id>] [--dry-run]

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"

PROFILE_ARG=""
DRY_RUN=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --profile)
      if [[ $# -lt 2 ]]; then
        echo "ERROR: --profile requires a value." >&2
        exit 1
      fi
      PROFILE_ARG="$2"
      shift 2
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    -h|--help)
      echo "Usage: $0 [--profile <id>] [--dry-run]"
      exit 0
      ;;
    *)
      echo "ERROR: Unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

resolve_hardware_profile() {
  if [[ -n "${PROFILE_ARG}" ]]; then
    echo "${PROFILE_ARG}"
    return
  fi
  if [[ -n "${HARDWARE_PROFILE:-}" ]]; then
    echo "${HARDWARE_PROFILE}"
    return
  fi

  local os_name arch_name
  os_name="$(uname -s)"
  arch_name="$(uname -m)"
  if [[ "${os_name}" == "Darwin" && "${arch_name}" == "arm64" ]]; then
    echo "metal-24gb"
    return
  fi

  echo "metal-24gb"
}

find_lc_server() {
  local candidates=(
    "${REPO_ROOT}/rust_daemon/target/release/lc-server"
    "${REPO_ROOT}/rust_daemon/target/debug/lc-server"
    "${REPO_ROOT}/target/release/lc-server"
    "${REPO_ROOT}/target/debug/lc-server"
  )
  local candidate
  for candidate in "${candidates[@]}"; do
    if [[ -x "${candidate}" ]]; then
      echo "${candidate}"
      return 0
    fi
  done

  if command -v lc-server >/dev/null 2>&1; then
    command -v lc-server
    return 0
  fi

  return 1
}

export HARDWARE_PROFILE="$(resolve_hardware_profile)"
export LC_INFERENCE_PROVIDER="ollama"
export LC_OLLAMA_BASE_URL="http://127.0.0.1:11434"
export HF_HUB_OFFLINE="1"
export TRANSFORMERS_OFFLINE="1"
export DO_NOT_TRACK="1"
export OLLAMA_FLASH_ATTENTION="1"
export OLLAMA_KV_CACHE_TYPE="q8_0"
export OLLAMA_NUM_PARALLEL="1"
export OLLAMA_KEEP_ALIVE="10m"
export OLLAMA_MAX_LOADED_MODELS="1"

OLLAMA_TAGS_URL="${LC_OLLAMA_BASE_URL}/api/tags"
OLLAMA_REACHABLE="false"
if command -v curl >/dev/null 2>&1; then
  if curl -fsS --max-time 3 "${OLLAMA_TAGS_URL}" >/dev/null 2>&1; then
    OLLAMA_REACHABLE="true"
  else
    echo "WARN: Local Ollama daemon not reachable at ${OLLAMA_TAGS_URL}. Ensure Ollama is running offline before sending inference requests." >&2
  fi
else
  echo "WARN: curl not found; skipping local Ollama reachability check at ${OLLAMA_TAGS_URL}." >&2
fi

LC_SERVER_BIN=""
if LC_SERVER_BIN="$(find_lc_server)"; then
  :
else
  LC_SERVER_BIN=""
fi

echo "=== LocalCodex Native macOS Metal Launcher ==="
echo "Repo Root:                ${REPO_ROOT}"
echo "HARDWARE_PROFILE:         ${HARDWARE_PROFILE}"
echo "LC_INFERENCE_PROVIDER:    ${LC_INFERENCE_PROVIDER}"
echo "LC_OLLAMA_BASE_URL:       ${LC_OLLAMA_BASE_URL} (reachable: ${OLLAMA_REACHABLE})"
echo "HF_HUB_OFFLINE:           ${HF_HUB_OFFLINE}"
echo "TRANSFORMERS_OFFLINE:     ${TRANSFORMERS_OFFLINE}"
echo "DO_NOT_TRACK:             ${DO_NOT_TRACK}"
echo "OLLAMA_FLASH_ATTENTION:   ${OLLAMA_FLASH_ATTENTION}"
echo "OLLAMA_KV_CACHE_TYPE:     ${OLLAMA_KV_CACHE_TYPE}"
echo "OLLAMA_NUM_PARALLEL:      ${OLLAMA_NUM_PARALLEL}"
echo "OLLAMA_KEEP_ALIVE:        ${OLLAMA_KEEP_ALIVE}"
echo "OLLAMA_MAX_LOADED_MODELS: ${OLLAMA_MAX_LOADED_MODELS}"
if [[ -n "${LC_SERVER_BIN}" ]]; then
  echo "lc-server binary:         ${LC_SERVER_BIN}"
else
  echo "lc-server binary:         <not found>"
fi

if [[ "${DRY_RUN}" -eq 1 ]]; then
  echo "[DryRun] Configuration resolved; skipping process launch."
  exit 0
fi

if [[ -z "${LC_SERVER_BIN}" ]]; then
  echo "ERROR: Could not locate lc-server under rust_daemon/target/{release,debug}, target/{release,debug}, or PATH. Build with 'cargo build --release' first." >&2
  exit 1
fi

cd "${REPO_ROOT}"
exec "${LC_SERVER_BIN}"
