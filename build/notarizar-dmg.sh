#!/bin/bash
# Notarizes and staples the DMG made by `npm run release:mac` (the app inside already carries its ticket).
set -euo pipefail
cd "$(dirname "$0")/.."
DMG="${OUT:-dist}/Tele2Drive-mac-$(node -p "require('./package.json').version")-arm64.dmg"
xcrun notarytool submit "$DMG" --keychain-profile "${NOTARY_PROFILE:-dev-notary}" --wait
xcrun stapler staple "$DMG"
spctl --assess --type open --context context:primary-signature --verbose=2 "$DMG"
