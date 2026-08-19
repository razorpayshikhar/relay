#!/usr/bin/env bash
# Regenerates the whole Relay macOS icon set from source. Idempotent.
#
#   apps/desktop/scripts/build-icons.sh
#
# 1. renders both 1024px mark variants (make-icon.py — no PIL/ImageMagick needed)
# 2. runs `tauri icon` to derive the standard set (.icns/.ico/pngs)
# 3. re-stitches icon.icns with `iconutil` so the 16pt representations use the
#    simplified single-chevron mark (see make-icon.py's docstring for why)
# 4. prunes the iOS/Android/Windows-Store variants `tauri icon` also emits —
#    this build targets macOS only.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
desktop="$(dirname "$here")"
src="$desktop/icons-src"
icons="$desktop/src-tauri/icons"

echo "==> rendering source marks"
python3 "$here/make-icon.py" "$src/relay-1024.png" --mark double
python3 "$here/make-icon.py" "$src/relay-small-1024.png" --mark single

echo "==> tauri icon"
(cd "$desktop" && ./node_modules/.bin/tauri icon "$src/relay-1024.png" --output "$icons")

echo "==> pruning non-macOS variants"
rm -rf "$icons/android" "$icons/ios" \
  "$icons"/Square*Logo.png "$icons"/StoreLogo.png

echo "==> stitching size-tuned icon.icns"
set_dir="$(mktemp -d)/relay.iconset"
mkdir -p "$set_dir"
# 16pt (16px + 32px @2x) and the 32px slot get the simplified mark; everything
# from 64px up gets the full double-chevron mark.
sips -Z 16 "$src/relay-small-1024.png" --out "$set_dir/icon_16x16.png" >/dev/null
sips -Z 32 "$src/relay-small-1024.png" --out "$set_dir/icon_16x16@2x.png" >/dev/null
sips -Z 32 "$src/relay-small-1024.png" --out "$set_dir/icon_32x32.png" >/dev/null
sips -Z 64 "$src/relay-1024.png" --out "$set_dir/icon_32x32@2x.png" >/dev/null
sips -Z 128 "$src/relay-1024.png" --out "$set_dir/icon_128x128.png" >/dev/null
sips -Z 256 "$src/relay-1024.png" --out "$set_dir/icon_128x128@2x.png" >/dev/null
sips -Z 256 "$src/relay-1024.png" --out "$set_dir/icon_256x256.png" >/dev/null
sips -Z 512 "$src/relay-1024.png" --out "$set_dir/icon_256x256@2x.png" >/dev/null
sips -Z 512 "$src/relay-1024.png" --out "$set_dir/icon_512x512.png" >/dev/null
cp "$src/relay-1024.png" "$set_dir/icon_512x512@2x.png"
iconutil -c icns "$set_dir" -o "$icons/icon.icns"
# keep the standalone 32x32.png (used for the window icon) on the simple mark too
sips -Z 32 "$src/relay-small-1024.png" --out "$icons/32x32.png" >/dev/null

echo "==> done"
ls -la "$icons"
