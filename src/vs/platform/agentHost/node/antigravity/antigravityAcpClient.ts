/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { StringDecoder } from 'string_decoder';
import { DeferredPromise } from '../../../../base/common/async.js';
import { Emitter } from '../../../../base/common/event.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { ILogService } from '../../../log/common/log.js';
import { getAgentCliEnvironment } from '../shared/agentAccounts.js';

/** A tool call as the Agent Client Protocol reports it; updates carry only what changed. */
export interface IAcpToolCall {
	readonly toolCallId: string;
	readonly name?: string;
	readonly title?: string;
	readonly kind?: string;
	readonly status?: 'pending' | 'in_progress' | 'completed' | 'failed';
	readonly locations?: readonly { readonly path: string }[];
	readonly rawInput?: Record<string, unknown>;
	readonly content?: readonly { readonly type: string; readonly content?: { readonly type: string; readonly text?: string } }[];
}

export interface IAcpSessionUpdate extends Partial<IAcpToolCall> {
	readonly sessionUpdate: string;
}

export interface IAcpPermissionRequest {
	readonly sessionId: string;
	readonly toolCall: IAcpToolCall;
	readonly options: readonly { readonly optionId: string; readonly kind: string }[];
}

export type AcpPermissionOutcome = { readonly outcome: 'cancelled' } | { readonly outcome: 'selected'; readonly optionId: string };

export interface IAcpClientDelegate {
	onSessionUpdate(sessionId: string, update: IAcpSessionUpdate): void;
	onPermissionRequest(request: IAcpPermissionRequest): Promise<AcpPermissionOutcome>;
}

class AcpError extends Error {
	constructor(readonly code: number, message: string) {
		super(message);
	}
}

interface IWireMessage {
	readonly id?: string | number;
	readonly method?: string;
	readonly params?: unknown;
	readonly result?: unknown;
	readonly error?: { readonly code: number; readonly message: string };
}

/**
 * The folder under `~/.gemini` that keeps the conversations. The Antigravity extension of VS Code uses this one rather
 * than the CLI's own `antigravity-cli`, so both editors share their conversations.
 */
const ANTIGRAVITY_APP_DATA_DIR = 'antigravity';

/** Speaks the Agent Client Protocol (JSON-RPC over newline-delimited JSON) with an `agy acp` child process. */
export class AntigravityAcpClient extends Disposable {

	private readonly _onDidExit = this._register(new Emitter<void>());
	readonly onDidExit = this._onDidExit.event;

	private readonly _pending = new Map<number, DeferredPromise<unknown>>();
	private readonly _child: ChildProcessWithoutNullStreams;
	private _nextId = 1;
	private _exited = false;

	constructor(
		executable: string,
		private readonly _delegate: IAcpClientDelegate,
		@ILogService private readonly _logService: ILogService,
	) {
		super();
		this._child = spawn(executable, ['acp', '--app-data-dir', ANTIGRAVITY_APP_DATA_DIR], { env: getAgentCliEnvironment(), stdio: ['pipe', 'pipe', 'pipe'] });
		const decoder = new StringDecoder('utf8');
		let buffer = '';
		this._child.stdout.on('data', (chunk: Buffer) => {
			const lines = (buffer + decoder.write(chunk)).split('\n');
			buffer = lines.pop()!;
			for (const line of lines) {
				this._handleLine(line);
			}
		});
		this._child.stderr.on('data', chunk => this._logService.trace(`[Antigravity stderr] ${String(chunk).trimEnd()}`));
		this._child.stdin.on('error', error => this._handleExit(error.message));
		this._child.on('error', error => this._handleExit(error.message));
		this._child.on('exit', (code, signal) => this._handleExit(`exit code ${code ?? signal}`));
	}

	initialize(): Promise<unknown> {
		return this.request('initialize', {
			protocolVersion: 1,
			// The agent reads and writes files itself, so edits are on disk when a tool call completes.
			clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
			clientInfo: { name: 'vscode', title: 'Visual Studio Code', version: '1.0.0' },
		});
	}

	request<T>(method: string, params: unknown): Promise<T> {
		if (this._exited) {
			return Promise.reject(new Error('The Antigravity process is not running.'));
		}
		const id = this._nextId++;
		const deferred = new DeferredPromise<unknown>();
		this._pending.set(id, deferred);
		this._send({ id, method, params });
		return deferred.p as Promise<T>;
	}

	notify(method: string, params: unknown): void {
		this._send({ method, params });
	}

	private _send(message: IWireMessage): void {
		if (!this._exited) {
			this._child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
		}
	}

	private _handleLine(line: string): void {
		if (!line.trim()) {
			return;
		}
		let message: IWireMessage;
		try {
			message = JSON.parse(line);
		} catch {
			this._logService.warn('[Antigravity] Ignoring output that is not JSON');
			return;
		}
		if (message.method !== undefined) {
			this._handleIncoming(message).catch(error => {
				this._logService.error(error, `[Antigravity] Failed to handle ${message.method}`);
				if (message.id !== undefined) {
					this._send({ id: message.id, error: { code: -32603, message: 'Internal error' } });
				}
			});
			return;
		}
		const pending = this._pending.get(Number(message.id));
		this._pending.delete(Number(message.id));
		if (message.error) {
			pending?.error(new AcpError(message.error.code, message.error.message));
		} else {
			pending?.complete(message.result);
		}
	}

	private async _handleIncoming(message: IWireMessage): Promise<void> {
		switch (message.method) {
			case 'session/update': {
				const { sessionId, update } = message.params as { sessionId: string; update: IAcpSessionUpdate };
				this._delegate.onSessionUpdate(sessionId, update);
				break;
			}
			case 'session/request_permission': {
				const outcome = await this._delegate.onPermissionRequest(message.params as IAcpPermissionRequest);
				this._send({ id: message.id, result: { outcome } });
				break;
			}
			default:
				if (message.id !== undefined) {
					this._send({ id: message.id, error: { code: -32601, message: `Method not found: ${message.method}` } });
				}
		}
	}

	private _handleExit(reason: string): void {
		if (this._exited) {
			return;
		}
		this._exited = true;
		this._logService.info(`[Antigravity] Process ended: ${reason}`);
		for (const pending of this._pending.values()) {
			pending.error(new Error(`The Antigravity process ended unexpectedly (${reason}).`));
		}
		this._pending.clear();
		this._onDidExit.fire();
	}

	override dispose(): void {
		this._handleExit('disposed');
		this._child.kill();
		super.dispose();
	}
}
