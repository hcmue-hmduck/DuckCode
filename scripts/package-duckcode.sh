#!/usr/bin/env bash
#---------------------------------------------------------------------------------------------
#  Copyright (c) Microsoft Corporation. All rights reserved.
#  Licensed under the MIT License. See License.txt in the project root for license information.
#---------------------------------------------------------------------------------------------

# Builds DuckCode.app and DuckCode.dmg for macOS on Apple silicon, next to the repository.
# Pass --skip-build to only add to and sign an app that was built before.

set -euo pipefail

cd "$(dirname "$0")/.."
OUT="$(dirname "$PWD")/VSCode-darwin-arm64"
APP="$OUT/DuckCode.app"
RES="$APP/Contents/Resources/app"
DMG="$(dirname "$PWD")/DuckCode.dmg"

if [ "${1:-}" != "--skip-build" ]; then
	node --experimental-strip-types --max-old-space-size=6144 ./node_modules/gulp/bin/gulp.js vscode-darwin-arm64-min
fi

# Source maps, and the runtime of Copilot, which this build does not offer
find "$RES/out" "$RES/extensions" -name '*.map' -delete
rm -rf "$RES/node_modules.asar.unpacked/@microsoft/copilot-sdk-darwin-arm64"

# The Claude and Codex SDKs, which agentHostMain.ts looks for in this folder
rm -rf "$RES/agent-sdks"
copy_package() {
	mkdir -p "$(dirname "$RES/agent-sdks/node_modules/$2")"
	cp -RL "$1" "$RES/agent-sdks/node_modules/$2"
}
CLAUDE="$(cd node_modules/@anthropic-ai/claude-agent-sdk && pwd -P)"
CODEX="$(cd node_modules/@openai/codex && pwd -P)"
copy_package "$CLAUDE" @anthropic-ai/claude-agent-sdk
copy_package "$CLAUDE-darwin-arm64" @anthropic-ai/claude-agent-sdk-darwin-arm64
copy_package "$CODEX" @openai/codex
copy_package "$CODEX-darwin-arm64" @openai/codex-darwin-arm64
find "$RES/agent-sdks" \( -name '*.d.ts' -o -name 'browser-sdk.js' \) -delete

# Signed for this machine only, as there is no developer certificate
codesign --force --deep --sign - "$APP"
codesign --verify "$APP"

rm -f "$DMG"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
cp -Rc "$APP" "$STAGE/"
ln -s /Applications "$STAGE/Applications"
hdiutil create -quiet -volname DuckCode -srcfolder "$STAGE" -format UDZO "$DMG"
du -sh "$APP" "$DMG"
