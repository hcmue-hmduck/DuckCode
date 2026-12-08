/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { listenStream } from '../../../../base/common/stream.js';
import { URI } from '../../../../base/common/uri.js';
import { IFileService } from '../../../files/common/files.js';
import { getCodexRolloutThreadCoordinationCall, isCodexRolloutThreadCoordinationInput, type ICodexThreadCoordinationCall } from './codexThreadCoordination.js';

export interface ICodexRolloutModel {
	readonly modelProvider: string;
	readonly modelId: string;
}

export interface ICodexRolloutMetadata {
	readonly isDesktop: boolean;
	readonly originModelProvider?: string;
	readonly selectedModel?: ICodexRolloutModel;
	readonly modelsByTurnId: ReadonlyMap<string, ICodexRolloutModel>;
	readonly threadCoordinationByTurnId: ReadonlyMap<string, readonly ICodexThreadCoordinationCall[]>;
}

interface ICodexRolloutRecord {
	readonly type?: string;
	readonly payload?: {
		readonly originator?: string;
		readonly model_provider?: string;
		readonly type?: string;
		readonly turn_id?: string;
		readonly model?: string;
		readonly thread_settings?: {
			readonly model?: string;
			readonly model_provider_id?: string;
		};
		readonly call_id?: string;
		readonly name?: string;
		readonly input?: string;
		readonly output?: string | readonly {
			readonly type?: string;
			readonly text?: string;
		}[];
		readonly internal_chat_message_metadata_passthrough?: {
			readonly turn_id?: string;
		};
	};
}

/** Codex writes a record's types first, well within this many bytes of its line. */
const RECORD_HEAD_LENGTH = 512;

/** Reads the model provenance needed to restore a persisted Codex Desktop thread. */
export async function readCodexRolloutMetadata(fileService: IFileService, path: string): Promise<ICodexRolloutMetadata> {
	const stream = (await fileService.readFileStream(URI.file(path))).value;
	return new Promise<ICodexRolloutMetadata>((resolve, reject) => {
		const modelsByTurnId = new Map<string, ICodexRolloutModel>();
		const threadCoordinationByTurnId = new Map<string, ICodexThreadCoordinationCall[]>();
		const pendingThreadCoordination = new Map<string, { readonly turnId: string; readonly input: string }>();
		let isDesktop = false;
		let originModelProvider: string | undefined;
		let currentModel: ICodexRolloutModel | undefined;

		const acceptLine = (line: string) => {
			let record: ICodexRolloutRecord;
			try {
				record = JSON.parse(line);
			} catch {
				return;
			}
			const payload = record.payload;
			if (!payload) {
				return;
			}
			if (record.type === 'response_item') {
				if (payload.type === 'custom_tool_call' && payload.call_id && payload.input) {
					const turnId = payload.internal_chat_message_metadata_passthrough?.turn_id;
					if (turnId && isCodexRolloutThreadCoordinationInput(payload.input)) {
						pendingThreadCoordination.set(payload.call_id, { turnId, input: payload.input });
					}
				} else if (payload.type === 'custom_tool_call_output' && payload.call_id) {
					const pending = pendingThreadCoordination.get(payload.call_id);
					pendingThreadCoordination.delete(payload.call_id);
					if (pending) {
						const output = typeof payload.output === 'string'
							? [payload.output]
							: payload.output?.flatMap(item => item.type === 'input_text' && typeof item.text === 'string' ? [item.text] : []) ?? [];
						const coordination = getCodexRolloutThreadCoordinationCall(pending.input, output);
						if (coordination) {
							const calls = threadCoordinationByTurnId.get(pending.turnId);
							if (calls) {
								calls.push(coordination);
							} else {
								threadCoordinationByTurnId.set(pending.turnId, [coordination]);
							}
						}
					}
				}
				return;
			}
			if (record.type === 'session_meta') {
				isDesktop = payload.originator === 'Codex Desktop';
				originModelProvider = payload.model_provider;
				return;
			}
			if (record.type === 'turn_context' && payload.turn_id && payload.model) {
				currentModel = {
					modelProvider: currentModel?.modelProvider ?? originModelProvider ?? 'openai',
					modelId: payload.model,
				};
				modelsByTurnId.set(payload.turn_id, currentModel);
				return;
			}
			if (record.type !== 'event_msg') {
				return;
			}
			if (payload.type === 'thread_settings_applied') {
				const settings = payload.thread_settings;
				if (settings?.model && settings.model_provider_id) {
					currentModel = { modelProvider: settings.model_provider_id, modelId: settings.model };
				}
				return;
			}
			if (payload.type === 'task_started' && payload.turn_id && currentModel) {
				modelsByTurnId.set(payload.turn_id, currentModel);
			}
		};

		const isRelevant = (head: string) => {
			if (head.includes('"custom_tool_call_output"')) {
				return pendingThreadCoordination.size > 0;
			}
			return head.includes('"session_meta"') || head.includes('"turn_context"') || head.includes('"thread_settings_applied"') || head.includes('"task_started"') || head.includes('"custom_tool_call"');
		};

		// Rollouts reach hundreds of megabytes, mostly in lines that don't matter here: those are neither kept nor decoded.
		let parts: Uint8Array[] = [];
		let length = 0;
		let relevant: boolean | undefined;
		const acceptBytes = (bytes: Uint8Array, isLineEnd: boolean) => {
			if (relevant !== false && bytes.byteLength > 0) {
				parts.push(bytes);
				length += bytes.byteLength;
			}
			if (relevant === undefined && (isLineEnd || length >= RECORD_HEAD_LENGTH)) {
				relevant = isRelevant(Buffer.concat(parts, Math.min(length, RECORD_HEAD_LENGTH)).toString());
			}
			if (relevant && isLineEnd) {
				acceptLine(Buffer.concat(parts, length).toString());
			}
			if (isLineEnd || relevant === false) {
				parts = [];
				length = 0;
			}
			if (isLineEnd) {
				relevant = undefined;
			}
		};

		listenStream(stream, {
			onData: data => {
				const bytes = data.buffer;
				let start = 0;
				for (let newline = bytes.indexOf(10); newline >= 0; newline = bytes.indexOf(10, start)) {
					acceptBytes(bytes.subarray(start, newline), true);
					start = newline + 1;
				}
				acceptBytes(bytes.subarray(start), false);
			},
			onError: reject,
			onEnd: () => {
				acceptBytes(new Uint8Array(), true);
				resolve({
					isDesktop,
					originModelProvider,
					selectedModel: currentModel,
					modelsByTurnId,
					threadCoordinationByTurnId,
				});
			},
		});
	});
}
