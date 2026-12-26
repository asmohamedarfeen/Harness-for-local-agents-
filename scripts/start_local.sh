#!/usr/bin/env bash
# One-command offline launcher for LocalCodex (macOS / Linux).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

if [[ -f "$ROOT/VERSION" ]]; then
  VERSION="$(tr -d '[:space:]' < "$ROOT/VERSION")"
  VERSION="${VERSION:-2.4.0}"
else
  VERSION="2.4.0"
fi

if [[ -n "${HARDWARE_PROFILE:-}" ]]; then
  PROFILE="$HARDWARE_PROFILE"
else
  OS_NAME="$(uname -s)"
  ARCH_NAME="$(uname -m)"
  if [[ "$OS_NAME" == "Darwin" && "$ARCH_NAME" == "arm64" ]]; then
    PROFILE="metal-24gb"
  elif command -v nvidia-smi >/dev/null 2>&1; then
    VRAM_MB="$(nvidia-smi --query-gpu=memory.total --format=csv,noheader,nounits 2>/dev/null | head -n 1 | tr -d '[:space:]' || true)"
    if [[ "$VRAM_MB" =~ ^[0-9]+$ ]]; then
      if (( VRAM_MB >= 70000 )); then
        PROFILE="cuda-80gb"
      elif (( VRAM_MB >= 40000 )); then
        PROFILE="cuda-48gb"
      elif (( VRAM_MB >= 20000 )); then
        PROFILE="cuda-24gb"
      else
        PROFILE="cuda-8gb"
      fi
    else
      PROFILE="cuda-8gb"
    fi
  elif [[ "$OS_NAME" == "Darwin" ]]; then
    PROFILE="metal-24gb"
  else
    PROFILE="cuda-8gb"
  fi
fi

API_PORT="${LC_PORT:-8080}"
UI_PORT="${LC_UI_PORT:-3000}"
OLLAMA_URL="${LC_OLLAMA_BASE_URL:-http://127.0.0.1:11434}"

DEFAULT_MAX_MODELS=2
if [[ "$PROFILE" == "cuda-8gb" ]]; then
  DEFAULT_MAX_MODELS=1
fi
export OLLAMA_FLASH_ATTENTION="${OLLAMA_FLASH_ATTENTION:-1}"
export OLLAMA_KV_CACHE_TYPE="${OLLAMA_KV_CACHE_TYPE:-q8_0}"
export OLLAMA_NUM_PARALLEL="${OLLAMA_NUM_PARALLEL:-1}"
export OLLAMA_MAX_LOADED_MODELS="${OLLAMA_MAX_LOADED_MODELS:-$DEFAULT_MAX_MODELS}"
export LC_OLLAMA_KEEP_ALIVE="${LC_OLLAMA_KEEP_ALIVE:-30m}"

echo "=== LocalCodex v${VERSION} (profile=${PROFILE}) ==="
echo "Ollama tuning: flash_attn=${OLLAMA_FLASH_ATTENTION}, kv_cache=${OLLAMA_KV_CACHE_TYPE}, num_parallel=${OLLAMA_NUM_PARALLEL}, max_loaded=${OLLAMA_MAX_LOADED_MODELS}, keep_alive=${LC_OLLAMA_KEEP_ALIVE}"

if ! curl -sf "${OLLAMA_URL}/api/tags" >/dev/null 2>&1; then
  echo "WARN: Ollama is not responding at ${OLLAMA_URL}. Start it with 'ollama serve' or the desktop app."
fi

echo "Building lc-server..."
(cd "$ROOT/rust_daemon" && cargo build -p lc-server)

if [[ ! -d "$ROOT/frontend/dist" ]]; then
  echo "Building React UI..."
  (cd "$ROOT/frontend" && npm run build)
fi

SECRET="${LC_JWT_SECRET:-$(openssl rand -hex 32)}"

echo "Starting lc-server on http://127.0.0.1:${API_PORT} ..."
(
  cd "$ROOT/rust_daemon"
  LC_DRY_RUN=0 \
  LC_OLLAMA_BASE_URL="$OLLAMA_URL" \
  HARDWARE_PROFILE="$PROFILE" \
  LC_JWT_SECRET="$SECRET" \
  LC_PORT="$API_PORT" \
  ./target/debug/lc-server
) &
SERVER_PID=$!

echo "Starting React UI on http://127.0.0.1:${UI_PORT} ..."
python3 -m http.server "$UI_PORT" --bind 127.0.0.1 --directory "$ROOT/frontend/dist" &
UI_PID=$!

cleanup() {
  echo ""
  echo "Stopping LocalCodex..."
  kill "$SERVER_PID" "$UI_PID" 2>/dev/null || true
  wait "$SERVER_PID" "$UI_PID" 2>/dev/null || true
}
trap cleanup INT TERM

echo "Ready! Open http://127.0.0.1:${UI_PORT}  (Press Ctrl+C to stop)"
wait
