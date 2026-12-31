#!/usr/bin/env bash
# Collect the exact packages produced on the native runners.
set -euo pipefail
mkdir -p release/{full,client,daemon,install} "dist/updates/install/$VERSION" dist/updates/daemon/native
cp -l artifacts/full-*/* release/full/
cp -l artifacts/client-*/* release/client/
for native in artifacts/daemon-native-*; do
  cp -Rl "$native"/* dist/updates/daemon/native/
  find "$native" -name '*.tar.gz' -exec cp -l {} release/daemon/ \;
done
cp -l artifacts/daemon-src/*.tar.gz release/daemon/
cp -l artifacts/installer-*/* release/install/
cp -l release/install/* "dist/updates/install/$VERSION/"
# Only nightlies carry the Android app, and only when its build succeeded.
if [[ -d artifacts/android ]]; then
  mkdir -p release/android dist/updates/android
  cp -l artifacts/android/*.apk release/android/
  cp -l release/android/*.apk dist/updates/android/
fi
node scripts/desktop/make-update-feed.mjs --channel "$CHANNEL" --version "$VERSION" release/full
node scripts/desktop/make-update-feed.mjs --channel "$CHANNEL" --version "$VERSION" --client release/client
cp -l "release/daemon/hexbot-src-$VERSION.tar.gz" dist/updates/daemon/
node scripts/desktop/make-install-manifest.mjs --channel "$CHANNEL" --version "$VERSION" dist/updates
for edition in full client; do
  for arch in arm64 x64; do
    test -s "$(find "release/$edition" -name "*-$VERSION-mac-$arch.dmg")"
  done
  test -s "$(find "release/$edition" -name "*-$VERSION-linux-amd64.deb")"
done
