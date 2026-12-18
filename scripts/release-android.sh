#!/bin/bash
# Build the Android app and publish it for /get (web/get.js).
#   scripts/release-android.sh                 → builds, copies to ./data/downloads/android/ (a local node serves it)
#   scripts/release-android.sh <host-ip>       → builds, uploads to /opt/opportune/data/downloads/android/ on the box
#   NOTES="what changed" scripts/release-android.sh …   → shown on /get and in the app's update banner
#
# Signing: with apps/android/keystore.properties (gitignored; see apps/android/README.md "Release key") it builds a
# release APK. Without it, a debug APK signed with this Mac's ~/.android/debug.keystore. Android installs an update only
# over an APK with the same key, so pick one key and keep it: phones that have the debug build must uninstall to move.
set -eu
cd "$(dirname "$0")/.."
ROOT=$(pwd)
HOST=${1:-}
GRADLE=apps/android/app/build.gradle.kts
CODE=$(sed -n 's/^ *versionCode *= *\([0-9][0-9]*\).*/\1/p' "$GRADLE" | head -1)
NAME=$(sed -n 's/^ *versionName *= *"\([^"]*\)".*/\1/p' "$GRADLE" | head -1)
[ -n "$CODE" ] && [ -n "$NAME" ] || { echo "can't read versionCode/versionName from $GRADLE" >&2; exit 1; }

export JAVA_HOME=${JAVA_HOME:-/opt/homebrew/opt/openjdk@17}
if [ -f apps/android/keystore.properties ]; then TASK=assembleRelease; OUT=apps/android/app/build/outputs/apk/release/app-release.apk
else TASK=assembleDebug; OUT=apps/android/app/build/outputs/apk/debug/app-debug.apk; echo "no apps/android/keystore.properties: publishing a DEBUG build"; fi
(cd apps/android && ./gradlew -q ":app:$TASK")
[ -f "$OUT" ] || { echo "no APK at $OUT" >&2; exit 1; }

FILE="opportune-$NAME.apk"
STAGE=$(mktemp -d); trap 'rm -rf "$STAGE"' EXIT
cp "$OUT" "$STAGE/$FILE"
SHA=$(shasum -a 256 "$STAGE/$FILE" | cut -d' ' -f1)
SIZE=$(wc -c < "$STAGE/$FILE" | tr -d ' ')
node -e 'const [code, name, file, sha, size, notes] = process.argv.slice(1); process.stdout.write(JSON.stringify({ versionCode: Number(code), versionName: name, file, sha256: sha, size: Number(size), notes, publishedAt: new Date().toISOString() }, null, 2) + "\n")' \
  "$CODE" "$NAME" "$FILE" "$SHA" "$SIZE" "${NOTES:-}" > "$STAGE/release.json"

if [ -z "$HOST" ]; then
  mkdir -p "$ROOT/data/downloads/android"
  cp "$STAGE/$FILE" "$ROOT/data/downloads/android/"
  cp "$STAGE/release.json" "$ROOT/data/downloads/android/release.json"   # last, so the page never points at a missing file
  echo "published $FILE ($CODE) to data/downloads/android/"
else
  ssh "root@$HOST" 'mkdir -p /opt/opportune/data/downloads/android'
  scp -q "$STAGE/$FILE" "root@$HOST:/opt/opportune/data/downloads/android/"
  scp -q "$STAGE/release.json" "root@$HOST:/opt/opportune/data/downloads/android/release.json"
  ssh "root@$HOST" 'chown -R opportune:opportune /opt/opportune/data/downloads'
  echo "published $FILE ($CODE) to $HOST"
fi
