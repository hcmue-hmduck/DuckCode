#!/usr/bin/env bash
#---------------------------------------------------------------------------------------------
#  Copyright (c) Microsoft Corporation. All rights reserved.
#  Licensed under the MIT License. See License.txt in the project root for license information.
#---------------------------------------------------------------------------------------------

# Builds DuckCode next to the repository:
# - darwin-arm64 (the default): DuckCode.app and DuckCode.dmg
# - win32-x64 (in Git Bash on Windows): the VSCode-win32-x64 folder, a zip of it and the user setup
# Set DUCKCODE_PLATFORM to choose one. Pass --skip-build to only add to and package a build made before.

set -euo pipefail

cd "$(dirname "$0")/.."
PLATFORM="${DUCKCODE_PLATFORM:-darwin-arm64}"
PARENT="$(dirname "$PWD")"
OUT="$PARENT/VSCode-$PLATFORM"
VERSION="$(node -p "require('./package.json').version")"

case "$PLATFORM" in
	darwin-arm64) RES="$OUT/DuckCode.app/Contents/Resources/app" ;;
	win32-x64) RES="$OUT/resources/app" ;;
	*) echo "Unsupported platform: $PLATFORM" >&2; exit 1 ;;
esac

gulp() {
	node --experimental-strip-types --max-old-space-size="${DUCKCODE_MAX_OLD_SPACE:-6144}" ./node_modules/gulp/bin/gulp.js "$@"
}

# The real folder of an installed package, or of a package installed next to it, as a path the
# shell can use (pnpm links them)
package_folder() {
	local folder
	folder="$(node -p "const { join } = require('path'), { realpathSync } = require('fs'); realpathSync(join(realpathSync(process.argv[1]), process.argv[2] ? '../' + process.argv[2] : ''))" "$1" "${2:-}")"
	if command -v cygpath > /dev/null; then
		folder="$(cygpath -u "$folder")"
	fi
	echo "$folder"
}

if [ "${1:-}" != "--skip-build" ]; then
	gulp "vscode-$PLATFORM-min"
fi

# Source maps, and the runtime of Copilot, which this build does not offer
find "$RES/out" "$RES/extensions" -name '*.map' -delete
rm -rf "$RES/node_modules.asar.unpacked/@microsoft/copilot-sdk-$PLATFORM"

# The Claude and Codex SDKs, which agentHostMain.ts looks for in this folder
rm -rf "$RES/agent-sdks"
copy_package() {
	mkdir -p "$(dirname "$RES/agent-sdks/node_modules/$2")"
	cp -RL "$1" "$RES/agent-sdks/node_modules/$2"
}
copy_package "$(package_folder node_modules/@anthropic-ai/claude-agent-sdk)" @anthropic-ai/claude-agent-sdk
copy_package "$(package_folder node_modules/@anthropic-ai/claude-agent-sdk "claude-agent-sdk-$PLATFORM")" "@anthropic-ai/claude-agent-sdk-$PLATFORM"
copy_package "$(package_folder node_modules/@openai/codex)" @openai/codex
copy_package "$(package_folder node_modules/@openai/codex "codex-$PLATFORM")" "@openai/codex-$PLATFORM"
find "$RES/agent-sdks" \( -name '*.d.ts' -o -name 'browser-sdk.js' \) -delete

if [ "$PLATFORM" = darwin-arm64 ]; then
	APP="$OUT/DuckCode.app"
	DMG="$PARENT/DuckCode.dmg"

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
else
	# The updater that the setup runs, and the setup for the current user (no administrator needed)
	gulp vscode-win32-x64-inno-updater
	gulp vscode-win32-x64-user-setup
	SETUP="$PARENT/DuckCode-$VERSION-win32-x64-setup.exe"
	cp .build/win32-x64/user-setup/*.exe "$SETUP"

	ZIP="$PARENT/DuckCode-$VERSION-win32-x64.zip"
	rm -f "$ZIP"
	(cd "$OUT" && 7z a -tzip -mx5 "$(cygpath -w "$ZIP")" . > /dev/null)
	du -sh "$SETUP" "$ZIP"
fi
