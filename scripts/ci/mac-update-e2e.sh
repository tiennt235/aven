#!/usr/bin/env bash
# macOS CI: installs Aven 0.0.1 to a temp Applications folder, serves 0.0.2's
# zip and latest-mac.yml from localhost, starts 0.0.1 with the test-only
# AVEN_UPDATE_TEST_FEED / AVEN_UPDATE_TEST_INSTALL (download, then
# quitAndInstall at once), and waits for the installed bundle to report 0.0.2.
#   scripts/ci/mac-update-e2e.sh <gate dir holding 0.0.1/ and 0.0.2/>
set -euo pipefail

g="$(cd "${1:?gate dir}" && pwd)"
apps="$g/Applications"
feed="$g/feed"
home="$g/aven-home"
port=8765
rm -rf "$apps" "$feed" "$home"
mkdir -p "$apps" "$feed" "$home"

ditto -x -k "$g"/0.0.1/Aven-0.0.1-mac-arm64.zip "$apps"
cp "$g"/0.0.2/latest-mac.yml "$g"/0.0.2/*.zip "$g"/0.0.2/*.blockmap "$feed/"
app="$apps/Aven.app"
plist="$app/Contents/Info.plist"
version() { /usr/libexec/PlistBuddy -c "Print :CFBundleShortVersionString" "$plist" 2>/dev/null || true; }
echo "installed: $(version)"

python3 -m http.server "$port" --bind 127.0.0.1 --directory "$feed" >"$g/feed.log" 2>&1 &
srv=$!
cleanup() {
  pkill -f "$apps/Aven.app/" >/dev/null 2>&1 || true
  kill "$srv" >/dev/null 2>&1 || true
}
trap cleanup EXIT

# The updater checks once at start: launching before the feed listens fails the check with
# ERR_CONNECTION_REFUSED and the app never updates. Wait until the feed serves its manifest.
for _ in $(seq 1 60); do
  curl -fsS "http://127.0.0.1:$port/latest-mac.yml" >/dev/null 2>&1 && break
  kill -0 "$srv" 2>/dev/null || { echo "FAIL: the feed server exited"; cat "$g/feed.log"; exit 1; }
  sleep 0.5
done
curl -fsS "http://127.0.0.1:$port/latest-mac.yml" >/dev/null || { echo "FAIL: the feed never answered on port $port"; cat "$g/feed.log"; exit 1; }

AVEN_HOME="$home" AVEN_UPDATE_TEST_FEED="http://127.0.0.1:$port/" AVEN_UPDATE_TEST_INSTALL=1 \
  "$app/Contents/MacOS/Aven" >"$g/app.log" 2>&1 &

v=""
for _ in $(seq 1 240); do
  v="$(version)"
  [ "$v" = 0.0.2 ] && break
  sleep 1
done

echo "--- app log"; cat "$g/app.log" || true
echo "--- feed log"; cat "$g/feed.log" || true
echo "--- ShipIt log"; cat ~/Library/Caches/dev.aven.desktop.ShipIt/ShipIt_stderr.log 2>/dev/null || true

if [ "$v" != 0.0.2 ]; then
  echo "FAIL: installed app still reports '${v:-nothing}' after 4 minutes"
  exit 1
fi
codesign --verify --deep --strict "$app"
codesign -dvv "$app" 2>&1 | grep -x "Authority=Aven Self-Signed Code Signing"
echo "PASS: 0.0.1 updated itself to 0.0.2"
