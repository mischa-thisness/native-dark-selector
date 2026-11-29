#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SKIP_TESTS=0
if [[ "${1:-}" == "--skip-tests" ]]; then
  SKIP_TESTS=1
fi

# Validate manifest.json and extract version
VER="$(python3 - "$ROOT/manifest.json" <<'PY'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as f:
    m = json.load(f)
assert m.get("manifest_version") == 3, "Expected manifest_version 3"
assert m.get("version"), "Missing version in manifest.json"
print(m["version"])
PY
)"

# Run Node test suite when available (mirrors build.ps1 parity)
if [[ "$SKIP_TESTS" -eq 0 ]] && command -v node >/dev/null 2>&1 && [[ -d "$ROOT/tests" ]]; then
  (cd "$ROOT" && node --test tests/*.test.mjs)
fi

DIST="$ROOT/dist"
mkdir -p "$DIST"
ZIP_NAME="native-dark-selector-v${VER}-chrome.zip"
OUT="$DIST/$ZIP_NAME"
SUMS="$DIST/SHA256SUMS.txt"
rm -f "$OUT" "$SUMS"

# Build ZIP deterministically using Python zipfile (POSIX '/' paths, excludes OS junk files)
python3 - "$ROOT" "$OUT" <<'PY'
import os, sys, zipfile

root, out_path = sys.argv[1], sys.argv[2]
top_files = [
    "manifest.json",
    "background.js",
    "content.js",
    "shared.js",
    "popup.html",
    "popup.js",
    "popup.css",
    "prepaint-light.css",
    "prepaint-force.css",
    "assistant.html",
    "assistant.css",
    "assistant.js",
    "assistant-nlu.js",
]
ignored = {".DS_Store", "Thumbs.db", "desktop.ini"}

entries = []
for rel in top_files:
    full = os.path.join(root, rel)
    if not os.path.isfile(full):
        raise SystemExit(f"Missing required extension file: {rel}")
    entries.append((full, rel))

icons_dir = os.path.join(root, "icons")
for dirpath, _, filenames in os.walk(icons_dir):
    for name in filenames:
        if name in ignored or name.startswith("._"):
            continue
        full = os.path.join(dirpath, name)
        rel = os.path.relpath(full, root).replace(os.sep, "/")
        entries.append((full, rel))

entries.sort(key=lambda item: item[1])

with zipfile.ZipFile(out_path, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
    for full, arcname in entries:
        zf.write(full, arcname)
PY

# Generate SHA256SUMS.txt in standard lowercase format (matches build.ps1 & GitHub releases)
if command -v sha256sum >/dev/null 2>&1; then
  (cd "$DIST" && sha256sum "$ZIP_NAME" > "$SUMS")
elif command -v shasum >/dev/null 2>&1; then
  (cd "$DIST" && shasum -a 256 "$ZIP_NAME" > "$SUMS")
else
  python3 - "$OUT" "$ZIP_NAME" "$SUMS" <<'PY'
import hashlib, sys
h = hashlib.sha256(open(sys.argv[1], "rb").read()).hexdigest()
open(sys.argv[3], "w", encoding="utf-8", newline="\n").write(f"{h}  {sys.argv[2]}\n")
PY
fi

ls -lh "$OUT" "$SUMS"
cat "$SUMS"
