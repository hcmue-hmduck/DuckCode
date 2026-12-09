/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { constants, promises } from 'fs';
import { homedir } from 'os';
import { delimiter, join } from '../../../../base/common/path.js';
import { isWindows } from '../../../../base/common/platform.js';
import { findExecutable } from '../../../../base/node/processes.js';

/** The extension folders of the editors that may be installed on this machine, DuckCode's own among them. */
const EXTENSION_FOLDERS = ['.vscode-oss', '.vscode', '.vscode-insiders', '.vscode-oss-dev'];

/**
 * The executable inside the newest installed version of an extension. Agents run the one their own
 * extension ships, as other editors keep it, and with it the models it knows, up to date.
 */
async function findExtensionExecutable(extensionId: string, executable: readonly string[]): Promise<string | undefined> {
	const found: { readonly version: readonly number[]; readonly path: string }[] = [];
	for (const folder of EXTENSION_FOLDERS) {
		const extensions = join(homedir(), folder, 'extensions');
		for (const name of await promises.readdir(extensions).catch(() => [])) {
			const version = name.startsWith(`${extensionId}-`) ? /^(?<version>\d+\.\d+\.\d+)(?:-|$)/.exec(name.substring(extensionId.length + 1))?.groups?.version : undefined;
			if (version) {
				found.push({ version: version.split('.').map(Number), path: join(extensions, name, ...executable) });
			}
		}
	}
	found.sort((a, b) => b.version[0] - a.version[0] || b.version[1] - a.version[1] || b.version[2] - a.version[2]);
	for (const { path } of found) {
		try {
			await promises.access(path, constants.X_OK);
			return path;
		} catch {
			// Built for another platform, or only partly installed
		}
	}
	return undefined;
}

/** An agent's CLI installed without an editor, such as by its own installer, which puts it on `PATH` or in `~/.local/bin`. */
export function findInstalledAgentExecutable(name: string): Promise<string | undefined> {
	const path = Object.entries(process.env).find(([key]) => key.toUpperCase() === 'PATH')?.[1] ?? '';
	return findExecutable(isWindows ? `${name}.exe` : name, undefined, [...path.split(delimiter).filter(Boolean), join(homedir(), '.local', 'bin')]);
}

/** The Claude executable of the newest installed Claude Code extension, if any. */
export function findClaudeExtensionExecutable(): Promise<string | undefined> {
	return findExtensionExecutable('anthropic.claude-code', ['resources', 'native-binary', isWindows ? 'claude.exe' : 'claude']);
}

/** The Codex executable of the newest installed Codex extension, if any. */
export function findCodexExtensionExecutable(): Promise<string | undefined> {
	const os = process.platform === 'darwin' ? 'macos' : isWindows ? 'windows' : 'linux';
	const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
	return findExtensionExecutable('openai.chatgpt', ['bin', `${os}-${arch}`, isWindows ? 'codex.exe' : 'codex']);
}
