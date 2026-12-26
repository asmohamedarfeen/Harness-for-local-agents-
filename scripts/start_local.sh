#!/usr/bin/env bash
# One-command offline launcher for LocalCodex (macOS / Linux).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

REBUILD_UI=0
DEV_AUTH="${LC_DEV_AUTH:-0}"

for arg in "$@"; do
  case "$arg" in
    --rebuild)
      REBUILD_UI=1
      ;;
    --dev-auth)
      DEV_AUTH=1
      ;;
    -h|--help)
      echo "Usage: $0 [--rebuild] [--dev-auth]"
      exit 0
      ;;
    *)
      echo "Unknown option: $arg" >&2
      exit 1
      ;;
  esac
done

VERSION="0.0.0"
if [[ -f "$ROOT/VERSION" ]]; then
  VERSION="$(tr -d '[:space:]' < "$ROOT/VERSION")"
fi

PROFILE="${HARDWARE_PROFILE:-metal-24gb}"
API_PORT="${LC_PORT:-8080}"
UI_PORT="${LC_UI_PORT:-3000}"
OLLAMA_URL="${LC_OLLAMA_BASE_URL:-http://127.0.0.1:11434}"

echo "=== LocalCodex v${VERSION} (profile=$PROFILE) ==="

if ! curl -sf "${OLLAMA_URL}/api/tags" >/dev/null 2>&1; then
  echo "WARN: Ollama is not responding at ${OLLAMA_URL}. Start it with 'ollama serve' or the desktop app."
fi

echo "Building lc-server..."
(cd "$ROOT/rust_daemon" && cargo build -p lc-server)

DIST_INDEX="$ROOT/frontend/dist/index.html"
NEEDS_UI_BUILD=0
if [[ "$REBUILD_UI" -eq 1 || ! -d "$ROOT/frontend/dist" || ! -f "$DIST_INDEX" ]]; then
  NEEDS_UI_BUILD=1
elif [[ "$ROOT/frontend/package.json" -nt "$DIST_INDEX" ]]; then
  NEEDS_UI_BUILD=1
elif [[ -n "$(find "$ROOT/frontend/src" -type f -newer "$DIST_INDEX" -print -quit 2>/dev/null)" ]]; then
  NEEDS_UI_BUILD=1
fi

if [[ "$NEEDS_UI_BUILD" -eq 1 ]]; then
  echo "Building React UI..."
  (cd "$ROOT/frontend" && npm run build)
fi

SECRET="${LC_JWT_SECRET:-$(openssl rand -hex 32)}"

echo "Starting lc-server on http://127.0.0.1:${API_PORT} (LC_DEV_AUTH=${DEV_AUTH}) ..."
(
  cd "$ROOT/rust_daemon"
  if [[ -n "${LC_ADMIN_USER:-}" ]]; then export LC_ADMIN_USER; fi
  if [[ -n "${LC_ADMIN_PASSWORD:-}" ]]; then export LC_ADMIN_PASSWORD; fi
  LC_DRY_RUN=0 \
  LC_OLLAMA_BASE_URL="$OLLAMA_URL" \
  HARDWARE_PROFILE="$PROFILE" \
  LC_JWT_SECRET="$SECRET" \
  LC_PORT="$API_PORT" \
  LC_DEV_AUTH="$DEV_AUTH" \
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
