#!/bin/bash
# Downloads the official rclone for Apple Silicon into vendor/, checking the published SHA-256.
set -euo pipefail
cd "$(dirname "$0")/.."
V=v1.76.1
SHA=f8a11796fca19cf93e8f2ea9975c63ce976b48975af3f3ccf734441479eac292
if [ -x vendor/rclone ] && vendor/rclone version | head -1 | grep -qx "rclone $V"; then exit 0; fi
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
curl -fsSL -o "$T/r.zip" "https://downloads.rclone.org/$V/rclone-$V-osx-arm64.zip"
echo "$SHA  $T/r.zip" | shasum -a 256 -c -
unzip -qjo "$T/r.zip" "*/rclone" -d vendor
chmod +x vendor/rclone
