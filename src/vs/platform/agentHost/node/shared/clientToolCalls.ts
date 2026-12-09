/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { CancellationError } from '../../../../base/common/errors.js';
import { PendingRequestRegistry } from '../../common/pendingRequestRegistry.js';

/**
 * Pairs the results of tools that a client runs with the calls of an agent that waits for them.
 * The client runs a tool as soon as it is approved, so its result can arrive before the agent asks for it.
 */
export class ClientToolCalls {

	/** Results of tools whose permission was requested, until the agent runs them. */
	private readonly _parked = new Map<string, Promise<CallToolResult>>();

	constructor(private readonly _pending = new PendingRequestRegistry<CallToolResult>()) { }

	/** Asks for permission to run a tool, ready for its result to arrive any time after that. */
	async requestPermission<T extends boolean | undefined>(toolCallId: string, ask: () => Promise<T>): Promise<T> {
		const result = this._pending.register(toolCallId);
		result.catch(() => { /* handled by whoever takes the result */ });
		this._parked.set(toolCallId, result);
		const approved = await ask();
		if (!approved) {
			this._parked.delete(toolCallId);
			this._pending.respond(toolCallId, { content: [] });
		}
		return approved;
	}

	/** Waits for the result of a tool. Calls `run` if no permission was requested, as then nothing made the client run it. */
	awaitResult(toolCallId: string, run: () => void): Promise<CallToolResult> {
		const parked = this._parked.get(toolCallId);
		if (parked) {
			this._parked.delete(toolCallId);
			return parked;
		}
		return this._pending.registerAndFire(toolCallId, run);
	}

	/** Returns whether the result was waited for. */
	complete(toolCallId: string, result: CallToolResult): boolean {
		return this._pending.respond(toolCallId, result);
	}

	cancelAll(): void {
		this._pending.rejectAll(new CancellationError());
		this._parked.clear();
	}
}
