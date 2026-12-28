#!/usr/bin/env bash
set -euo pipefail

MAC_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$MAC_DIR/.." && pwd)"
VERSION="0.5.0-beta13"

SRC_HTML="${1:-$REPO_ROOT/release/MeterMac-$VERSION.html}"
APP_BUNDLE="${2:-$REPO_ROOT/release/MeterMac.app}"
ZIP_OUT="${3:-$REPO_ROOT/release/MeterMac-$VERSION-macos-arm64.zip}"
BUILD_DIR="$MAC_DIR/build"

mkdir -p "$BUILD_DIR/modcache" "$(dirname "$APP_BUNDLE")"

if [ ! -f "$SRC_HTML" ]; then
    python3 "$REPO_ROOT/scripts/pack-web.py" "$SRC_HTML"
fi

echo "[1/5] Applying native desktop hooks to MeterMac.html..."
python3 "$REPO_ROOT/scripts/apply-native-hooks.py" "$SRC_HTML" "$BUILD_DIR/MeterMac.html"

echo "[2/5] Compiling IOKit USB helper..."
clang -O2 -arch arm64 -mmacosx-version-min=13.0 \
    -c "$MAC_DIR/native_helpers.c" \
    -o "$BUILD_DIR/native_helpers.o"

echo "[3/5] Compiling Swift macOS native host..."
TMPDIR=/tmp swiftc -O -whole-module-optimization \
    -module-cache-path "$BUILD_DIR/modcache" \
    -target arm64-apple-macosx13.0 \
    -import-objc-header "$MAC_DIR/native_helpers.h" \
    "$MAC_DIR/MeterHIDManager.swift" \
    "$MAC_DIR/main.swift" \
    "$BUILD_DIR/native_helpers.o" \
    -framework Cocoa \
    -framework WebKit \
    -framework IOKit \
    -framework UniformTypeIdentifiers \
    -o "$BUILD_DIR/MeterMac"

echo "[4/5] Assembling and signing MeterMac.app..."
rm -rf "$APP_BUNDLE"
mkdir -p "$APP_BUNDLE/Contents/MacOS" "$APP_BUNDLE/Contents/Resources"
cp "$MAC_DIR/Info.plist" "$APP_BUNDLE/Contents/Info.plist"
cp "$MAC_DIR/AppIcon.icns" "$APP_BUNDLE/Contents/Resources/AppIcon.icns"
cp "$BUILD_DIR/MeterMac.html" "$APP_BUNDLE/Contents/Resources/MeterMac.html"
cp "$BUILD_DIR/MeterMac" "$APP_BUNDLE/Contents/MacOS/MeterMac"
chmod +x "$APP_BUNDLE/Contents/MacOS/MeterMac"
codesign --force --deep --sign - "$APP_BUNDLE"

echo "[5/5] Packaging macOS Release archive..."
rm -f "$ZIP_OUT"
ditto -c -k --sequesterRsrc --keepParent "$APP_BUNDLE" "$ZIP_OUT"

ls -lh "$ZIP_OUT"
echo "Done: $APP_BUNDLE & $ZIP_OUT"
