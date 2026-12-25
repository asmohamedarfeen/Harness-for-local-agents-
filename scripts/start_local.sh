#!/usr/bin/env bash
# One-command offline launcher for LocalCodex (macOS / Linux).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

PROFILE="${HARDWARE_PROFILE:-metal-24gb}"
API_PORT="${LC_PORT:-8080}"
UI_PORT="${LC_UI_PORT:-3000}"
OLLAMA_URL="${LC_OLLAMA_BASE_URL:-http://127.0.0.1:11434}"

echo "=== LocalCodex v2.0.0 (profile=$PROFILE) ==="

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
