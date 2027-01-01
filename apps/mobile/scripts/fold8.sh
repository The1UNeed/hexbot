#!/usr/bin/env bash
# Same daemon and Pi prerequisites as smoke.mjs. Needs a JDK, adb, avdmanager
# and emulator on PATH, with the Android 37.0 Google APIs x86_64 system image.
# Run pnpm --filter @hexbot/mobile run smoke:fold8. Set FOLD8_16K=1 for the
# google_apis_ps16k image or HEXBOT_ANDROID_APK to test an existing APK.
# Append --actions to run the mobile workflows with a fresh daemon.
# FOLD8_ARM64=1 tests the ARM64 libraries via Android's native bridge.
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ -z ${HEXBOT_ANDROID_APK:-} ]]; then
  pnpm exec expo prebuild --no-clean --no-install --platform android
  build=(-PreactNativeArchitectures=x86_64,arm64-v8a)
  if [[ ${FOLD8_ARM64:-0} == 1 ]]; then
    # Under translation SoLoader searches the APK for the host ABI. Extract
    # the ARM64 libraries at install time for this emulator-only build.
    build=(-PreactNativeArchitectures=arm64-v8a -Pexpo.useLegacyPackaging=true)
  fi
  (cd android && NODE_ENV=production ./gradlew --no-daemon :app:assembleRelease "${build[@]}")
  HEXBOT_ANDROID_APK=android/app/build/outputs/apk/release/app-release.apk
fi
test -f "$HEXBOT_ANDROID_APK"
pnpm exec playwright install android

# Isolate all app data and system settings. Never use a connected phone.
export ANDROID_AVD_HOME
ANDROID_AVD_HOME=$(mktemp -d)
name=HexbotFold8$$
port=${FOLD8_PORT:-5576}
export ANDROID_SERIAL=emulator-$port
image=google_apis
if [[ ${FOLD8_16K:-0} == 1 ]]; then image=google_apis_ps16k; fi
pid=
cleanup() {
  if [[ -n $pid ]]; then
    kill "$pid" 2>/dev/null || true
    wait "$pid" || true
  fi
  rm -rf "$ANDROID_AVD_HOME"
}
trap cleanup EXIT
adb start-server
if adb -s "$ANDROID_SERIAL" get-state 2>/dev/null; then
  echo "Port $port is in use. Choose another even FOLD8_PORT." >&2
  exit 1
fi
avdmanager create avd -n "$name" -k "system-images;android-37.0;$image;x86_64" -d foldable_4_3 <<< no
# Standard Galaxy Z Fold8 panel resolutions. Keep the AVD's 420 dpi and
# hinge sensor. The cover is taller than the inner screen.
config="$ANDROID_AVD_HOME/$name.avd/config.ini"
sed -e 's/^hw.lcd.width=.*/hw.lcd.width=2448/' \
    -e 's/^hw.lcd.height=.*/hw.lcd.height=1848/' \
    -e 's/^hw.displayRegion.0.1.width=.*/hw.displayRegion.0.1.width=1248/' \
    -e 's/^hw.displayRegion.0.1.height=.*/hw.displayRegion.0.1.height=1972/' \
    -e 's/^hw.sensor.hinge.areas=.*/hw.sensor.hinge.areas=1224-0-0-1848/' \
    -e 's/^hw.ramSize=.*/hw.ramSize=5G/' "$config" > "$config.new"
mv "$config.new" "$config"
emulator -avd "$name" -port "$port" -no-window -no-snapshot -no-audio -no-boot-anim -gpu swiftshader -no-metrics &
pid=$!
SECONDS=0
until [[ $(adb shell getprop sys.boot_completed 2>/dev/null) == 1 ]]; do
  kill -0 "$pid"
  if (( SECONDS > 300 )); then echo "Android boot timed out" >&2; exit 1; fi
  sleep 1
done
[[ $(adb shell getprop ro.boot.qemu.avd_name) == "$name" ]]
adb shell settings put secure show_ime_with_hard_keyboard 1
adb install "$HEXBOT_ANDROID_APK"
node scripts/smoke.mjs --fold8 "$@"
