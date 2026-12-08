/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { IAgentMetadataSource } from './metadata.js';

const CHECKPOINT_META_KEY = 'vscode.checkpoint';

/** The point of a chat that its files were restored to. */
export interface ICheckpointMeta {
	/** The chat's turns, oldest first. */
	readonly turns: readonly string[];
	/** How many of the turns the restored files include. */
	readonly count: number;
}

export function toCheckpointMeta(checkpoint: ICheckpointMeta): Record<string, unknown> {
	return { [CHECKPOINT_META_KEY]: checkpoint };
}

export function readCheckpointMeta(source: IAgentMetadataSource): ICheckpointMeta | undefined {
	const meta = source._meta;
	const value = meta?.[CHECKPOINT_META_KEY];
	if (typeof value !== 'object' || value === null) {
		return undefined;
	}
	const { turns, count } = value as { turns?: unknown; count?: unknown };
	return Array.isArray(turns) && turns.every(turn => typeof turn === 'string') && typeof count === 'number' && count >= 0 && count <= turns.length ? { turns, count } : undefined;
}
