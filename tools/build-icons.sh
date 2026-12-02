#!/bin/sh
# Перегенерирует PNG-иконки из tools/icon.html (macOS + Google Chrome).
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CHROME="${CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"

"$CHROME" \
  --headless=new \
  --disable-gpu \
  --hide-scrollbars \
  --force-device-scale-factor=1 \
  --default-background-color=00000000 \
  --window-size=128,128 \
  --screenshot="$ROOT/icons/icon128.png" \
  "file://$ROOT/tools/icon.html"

sips -z 48 48 "$ROOT/icons/icon128.png" --out "$ROOT/icons/icon48.png" >/dev/null
sips -z 32 32 "$ROOT/icons/icon128.png" --out "$ROOT/icons/icon32.png" >/dev/null
sips -z 16 16 "$ROOT/icons/icon128.png" --out "$ROOT/icons/icon16.png" >/dev/null

echo "Готово: icons/icon16.png, icon32.png, icon48.png, icon128.png"
