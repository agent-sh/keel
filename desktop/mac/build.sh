#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../.."
mode=${1:-build}
case "$mode" in build|test|install) ;; *) echo 'usage: desktop/build.sh [build|test|install]' >&2; exit 2 ;; esac
mkdir -p desktop/dist
stage=$(mktemp -d "$PWD/desktop/dist/.keel-mac.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
app="$stage/Keel.app"
mkdir -p "$app/Contents/"{MacOS,Helpers,Resources}
cp desktop/mac/Info.plist "$app/Contents/Info.plist"
plutil -lint "$app/Contents/Info.plist"
xcrun --sdk macosx swiftc -O -target "$(uname -m)-apple-macosx14.0" desktop/mac/*.swift -framework AppKit -framework WebKit -o "$app/Contents/MacOS/Keel"
"$app/Contents/MacOS/Keel" --check-paths desktop/test/paths.txt
if [[ -z "${KEEL_BIN:-}" ]]; then bun scripts/build.ts; fi
install -m 755 "${KEEL_BIN:-dist/keel}" "$app/Contents/Helpers/keel"
icons="$stage/Keel.iconset"
mkdir "$icons"
for size in 16 32 128 256 512; do
  for scale in 1 2; do
    pixels=$((size * scale))
    suffix=''; if [[ $scale == 2 ]]; then suffix='@2x'; fi
    sips -z "$pixels" "$pixels" ui/public/icon-512.png --out "$icons/icon_${size}x${size}${suffix}.png" >/dev/null
  done
done
iconutil -c icns "$icons" -o "$app/Contents/Resources/Keel.icns"
codesign --force --sign - "$app"
codesign --verify --deep --strict "$app"
# Rename within the destination, and only replace an existing Keel bundle.
replace_app() {
  local src=$1 dest=$2 folder parent
  parent=$(dirname "$dest"); mkdir -p "$parent"
  if [[ -e "$dest" && $(/usr/libexec/PlistBuddy -c 'Print CFBundleIdentifier' "$dest/Contents/Info.plist") != sh.agent.keel.desktop ]]; then
    echo "A different app already exists at $dest" >&2; exit 1
  fi
  folder=$(mktemp -d "$parent/.keel-install.XXXXXXXX")
  if ! ditto "$src" "$folder/Keel.app"; then rm -rf "$folder"; return 1; fi
  if [[ -e "$dest" ]]; then mv "$dest" "$folder/previous.app"; fi
  if ! mv "$folder/Keel.app" "$dest"; then
    if [[ -e "$folder/previous.app" ]]; then mv "$folder/previous.app" "$dest"; fi
    rm -rf "$folder"; return 1
  fi
  rm -rf "$folder"
}
if [[ $mode == test ]]; then
  # The test entry point only exists in this separate build. Exercise a real AppKit run loop and WKWebView.
  test_app="$stage/Test.app"
  ditto "$app" "$test_app"
  /usr/libexec/PlistBuddy -c 'Set CFBundleIdentifier sh.agent.keel.desktop.test' "$test_app/Contents/Info.plist"
  xcrun --sdk macosx swiftc -D KEEL_DESKTOP_TEST -target "$(uname -m)-apple-macosx14.0" desktop/mac/*.swift desktop/mac/test/Smoke.swift -framework AppKit -framework WebKit -o "$test_app/Contents/MacOS/Keel"
  codesign --force --sign - "$test_app"
  mkdir -p "$stage/workspace" "$stage/home"
  port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
  clean_test() {
    if [[ -f "$stage/state/daemon.lock" ]]; then
      "$test_app/Contents/Helpers/keel" drain --url "http://127.0.0.1:$port" >/dev/null 2>&1 || true
    fi
    rm -rf "$stage"
  }
  trap clean_test EXIT
  env -i PATH="$PATH" HOME="$stage/home" USER="$USER" KEEL_SYSTEM_KEYRING=off KEEL_CRED_GET=/usr/bin/false KEEL_STATE_DIR="$stage/state" KEEL_WORKSPACE="$stage/workspace" KEEL_URL="http://127.0.0.1:$port" /bin/bash -c '
    set -euo pipefail
    bun scripts/scratch-env.ts "$1/standins" > "$1/test-env.sh"
    source "$1/test-env.sh"
    bun test/e2e/fixtures/dev-site.ts "$KEEL_WORKSPACE/Focused project"
    exec "$2/Contents/MacOS/Keel"
  ' _ "$stage" "$test_app"
  curl --fail --silent "http://127.0.0.1:$port/api/health" >/dev/null
fi
replace_app "$app" "$PWD/desktop/dist/Keel.app"
if [[ $mode == install ]]; then
  replace_app "$app" "$HOME/Applications/Keel.app"
  echo "Installed $HOME/Applications/Keel.app"
else
  echo "Built $PWD/desktop/dist/Keel.app"
fi
