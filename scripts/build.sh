#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
VER="$(python3 -c "import json; print(json.load(open('$ROOT/manifest.json'))['version'])")"
mkdir -p "$ROOT/dist"
OUT="$ROOT/dist/native-dark-selector-v${VER}-chrome.zip"
rm -f "$OUT"
(
  cd "$ROOT"
  zip -qr "$OUT" manifest.json background.js content.js shared.js popup.html popup.js popup.css icons
)
ls -lh "$OUT"
