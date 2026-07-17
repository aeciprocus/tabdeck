#!/usr/bin/env bash
# Build the Chrome Web Store upload zip from an explicit allowlist.
# Usage: tools/package.sh   (from anywhere; resolves the repo root itself)
# Output: dist/ankiconnect-all-in-one-v<version>.zip
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

# Runtime files only. Anything not listed here does not ship.
INCLUDE=(
  manifest.json
  background
  shared
  overlay
  renderer
  content.js
  content.css
  popup.html
  popup.js
  setup.html
  setup.js
  io-editor.html
  io-editor.js
  offscreen.html
  offscreen.js
  icons
  vendor
  assets
)

for f in "${INCLUDE[@]}"; do
  [ -e "$f" ] || { echo "ERROR: allowlisted path missing: $f" >&2; exit 1; }
done

VERSION="$(python3 -c "import json; print(json.load(open('manifest.json'))['version'])")"
OUT="dist/ankiconnect-all-in-one-v${VERSION}.zip"

mkdir -p dist
rm -f "$OUT"
zip -r -q "$OUT" "${INCLUDE[@]}" -x "*.DS_Store"

echo "Built $OUT"
unzip -l "$OUT" | tail -1
