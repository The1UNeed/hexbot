#!/bin/sh
# Build the same private app for Electron, the daemon and Headless updates.
set -eu
name='Hexbot Computer Use'
contents="$1/$name.app/Contents"
case "$2" in
  arm64|aarch64) arch=arm64 ;;
  x64|x86_64) arch=x86_64 ;;
  *) exit 1 ;;
esac
case "${HEXBOT_CHANNEL:-dev}" in
  stable) suffix='' ;;
  nightly) suffix=.nightly ;;
  dev) suffix=.dev ;;
  *) exit 1 ;;
esac
mkdir -p "$contents/MacOS" "$contents/Resources"
contents=$(cd "$contents" && pwd)
cd "$(dirname "$0")"
cat > "$contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>app.hexbot.computer-use$suffix</string>
  <key>CFBundleName</key><string>$name</string>
  <key>CFBundleDisplayName</key><string>$name</string>
  <key>CFBundleExecutable</key><string>$name</string>
  <key>CFBundleIconFile</key><string>icon.icns</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSUIElement</key><true/>
</dict></plist>
PLIST
cp ../../../apps/desktop/build/icon.icns "$contents/Resources/icon.icns"
# Embed the same plain array literals the clients draw, without requiring
# Node or a web build on a Mac building the daemon alone.
script=$(mktemp)
trap 'rm -f "$script"' EXIT
{
  echo "'use strict'"
  sed -n -E '
    /^export const INK / { s/^export //; p; }
    /^export const (AVATAR_SHAPES|AVATAR_COLORS): /,/^]/ {
      s/^export const ([A-Z_]+): .* = /const \1 = /
      p
    }' ../../../apps/web/src/lib/face-geometry.ts
  cat mac-desktop.js
} > "$script"
xcrun clang -arch "$arch" -mmacosx-version-min=12.0 -O2 -fobjc-arc -Werror \
  -framework Foundation -framework OSAKit -framework Security -framework CoreGraphics \
  -Wl,-sectcreate,__TEXT,__mac_desktop,"$script" mac-computer-use.m -o "$contents/MacOS/$name"
codesign --force --sign - --timestamp=none "$contents/.."
