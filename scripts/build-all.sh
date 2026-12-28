#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
VERSION="0.5.0-beta13"

echo "=== [1/3] Packing standalone Web HTML ==="
python3 "$REPO_ROOT/scripts/pack-web.py" "$REPO_ROOT/release/MeterMac-$VERSION.html"

echo "=== [2/3] Building macOS arm64 MeterMac.app ==="
"$REPO_ROOT/macos/build.sh"

echo "=== [3/3] Building Windows 11 x64 single-file exe ==="
"$REPO_ROOT/windows/build.sh"

echo "=== Release Artifacts Ready ==="
ls -lh "$REPO_ROOT/release"
