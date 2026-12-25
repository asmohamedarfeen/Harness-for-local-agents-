#!/usr/bin/env bash
# Verifies SHA-256 checksums of scripts and hook definitions (zero-trust pattern).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

MANIFEST="${1:-.agents/hook-trust.sha256}"

if [[ ! -f "$MANIFEST" ]]; then
  echo "Generating initial hook trust manifest at $MANIFEST"
  mkdir -p "$(dirname "$MANIFEST")"
  shasum -a 256 scripts/*.sh > "$MANIFEST"
  exit 0
fi

shasum -a 256 -c "$MANIFEST"
echo "Hook trust verification passed."
