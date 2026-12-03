#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# The path goes in as an argument, never into the Python source.
VER="$(python3 -c 'import json, sys; print(json.load(open(sys.argv[1]))["version"])' "$ROOT/manifest.json")"
mkdir -p "$ROOT/dist"
OUT="$ROOT/dist/native-dark-selector-v${VER}-chrome.zip"
rm -f "$OUT"
(
  cd "$ROOT"
  zip -qr "$OUT" manifest.json background.js content.js shared.js popup.html popup.js popup.css icons styles
)
ls -lh "$OUT"
