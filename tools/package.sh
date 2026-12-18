#!/usr/bin/env bash
# Build the Chrome Web Store upload zip from an explicit allowlist.
# Usage: tools/package.sh   (from anywhere; resolves the repo root itself)
# Output: dist/tabdeck-v<version>.zip
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

# Runtime files only. Anything not listed here does not ship.
INCLUDE=(
  manifest.json
  LICENSE
  THIRD_PARTY_NOTICES.md
  background
  shared
  overlay
  renderer
  content.js
  content.css
  popup.html
  popup.js
  create.js
  settings-io.js
  setup.html
  setup.js
  disclosure.html
  disclosure.js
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

# Never zip a build that cannot parse. A syntax error in a content script is
# invisible until the browser tries to inject it — v2.5 shipped a content.js
# with a stray backtick inside a template literal and the overlay was dead on
# every page. `node --check` handles both classic scripts and ES modules.
# vendor/ is third-party and not ours to police.
PARSE_FAILED=0
while IFS= read -r js; do
  node --check "$js" 2>&1 || { echo "ERROR: does not parse: $js" >&2; PARSE_FAILED=1; }
done < <(find "${INCLUDE[@]}" -name '*.js' -not -path 'vendor/*' 2>/dev/null)
[ "$PARSE_FAILED" -eq 0 ] || { echo "ERROR: refusing to package a broken build." >&2; exit 1; }

VERSION="$(python3 -c "import json; print(json.load(open('manifest.json'))['version'])")"
OUT="dist/tabdeck-v${VERSION}.zip"

mkdir -p dist
rm -f "$OUT"
zip -r -q "$OUT" "${INCLUDE[@]}" -x "*.DS_Store"

echo "Built $OUT"
unzip -l "$OUT" | tail -1
