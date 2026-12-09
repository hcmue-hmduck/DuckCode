/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { execFile, spawn } from 'child_process';

/**
 * The sign-ins of Antigravity's CLI. On macOS it keeps the account it is signed in to in an item of the login keychain,
 * which it writes with the `security` tool, so this tool can read and write it too. The sign-ins of the accounts not in
 * use are kept in items of their own, so that each can be used again without signing in.
 */
export const ANTIGRAVITY_CREDENTIAL = { service: 'gemini', account: 'antigravity' };

/** The item that keeps the sign-in of an account that is not in use. */
export function savedAntigravityCredential(account: string): { readonly service: string; readonly account: string } {
	return { service: 'vscode-agent-accounts', account: `antigravity/${account}` };
}

interface IKeychainItem {
	readonly service: string;
	readonly account: string;
}

/** Exit code of `security` when the item is not in the keychain. */
const ITEM_NOT_FOUND = 44;

/** Reads the secret of an item, or `undefined` if there is no such item. */
export function readKeychainItem(item: IKeychainItem): Promise<string | undefined> {
	return new Promise((resolve, reject) => {
		execFile('security', ['find-generic-password', '-s', item.service, '-a', item.account, '-w'], (error, stdout) => {
			if (!error) {
				resolve(stdout.replace(/\n$/, ''));
			} else if (error.code === ITEM_NOT_FOUND) {
				resolve(undefined);
			} else {
				reject(error);
			}
		});
	});
}

/** Writes the secret of an item. It is passed on standard input, as hexadecimal, so that it neither shows in the arguments of a process nor needs quoting. */
export async function writeKeychainItem(item: IKeychainItem, secret: string): Promise<void> {
	if (/["\s]/.test(item.service + item.account)) {
		throw new Error(`Invalid keychain item ${item.service}`);
	}
	const hex = Buffer.from(secret, 'utf8').toString('hex');
	await new Promise<void>((resolve, reject) => {
		const child = spawn('security', ['-i'], { stdio: ['pipe', 'ignore', 'ignore'] });
		child.on('error', reject);
		child.on('exit', code => code === 0 ? resolve() : reject(new Error(`security exited with ${code}`)));
		child.stdin.end(`add-generic-password -U -s ${item.service} -a ${item.account} -X ${hex}\n`);
	});
	// `security -i` succeeds even when a command fails
	if (await readKeychainItem(item) !== secret) {
		throw new Error(`Failed to write keychain item ${item.service}`);
	}
}

/** Deletes an item, if there is one. */
export function deleteKeychainItem(item: IKeychainItem): Promise<void> {
	return new Promise((resolve, reject) => {
		execFile('security', ['delete-generic-password', '-s', item.service, '-a', item.account], error => !error || error.code === ITEM_NOT_FOUND ? resolve() : reject(error));
	});
}
