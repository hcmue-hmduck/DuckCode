/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Disposable, IDisposable } from '../../../base/common/lifecycle.js';
import { localize } from '../../../nls.js';
import { IInstantiationService } from '../../instantiation/common/instantiation.js';
import { ILogService } from '../../log/common/log.js';
import { AGENT_HOST_RESTORE_CHANGES_OPERATION_ID, type IChangesetOperationContext, type IChangesetOperationContribution, type IChangesetOperationHandler, type IChangesetOperationRegistry } from '../common/agentHostChangesetOperationService.js';
import { IAgentHostChangesetService } from '../common/agentHostChangesetService.js';
import { ChangesetKind, parseChangesetUri } from '../common/changesetUri.js';
import { IDiffComputeService } from '../common/diffComputeService.js';
import { readCheckpointMeta, type ICheckpointMeta } from '../common/meta/agentCheckpointMeta.js';
import type { IFileEditRecord, ISessionDatabase } from '../common/sessionDataService.js';
import type { InvokeChangesetOperationParams, InvokeChangesetOperationResult } from '../common/state/protocol/channels-changeset/commands.js';
import { JsonRpcErrorCodes, ProtocolError } from '../common/state/sessionProtocol.js';
import { ChangesetOperationScope, ChangesetOperationStatus, FileEditKind, type ChangesetOperation } from '../common/state/sessionState.js';
import { createFileEditBaselineRecord, fileEditContentEquals, isFileEditAcceptRecord, readFileEditEndContent } from './fileEditAccept.js';
import { getFileEditResourceKey, toFileEditResource } from './fileEditPath.js';
import { computeWorkingSetFileContents, type IWorkingSetFileContents } from './workingSetFileContents.js';

/**
 * Makes a Working Set match files that the client restored to an earlier turn of a chat: changes of later
 * turns are gone, and those of the turn itself can be kept or undone again, even when they were accepted.
 */
class AgentHostRestoreChangesOperationHandler implements IChangesetOperationHandler {

	readonly changesGitState = false;

	constructor(
		@ILogService private readonly _logService: ILogService,
		@IAgentHostChangesetService private readonly _changesets: IAgentHostChangesetService,
		@IDiffComputeService private readonly _diffComputeService: IDiffComputeService,
	) { }

	async invoke(params: InvokeChangesetOperationParams): Promise<InvokeChangesetOperationResult> {
		const parsed = parseChangesetUri(params.channel);
		const checkpoint = readCheckpointMeta(params);
		if (parsed?.kind !== ChangesetKind.WorkingSet || !checkpoint) {
			throw new ProtocolError(JsonRpcErrorCodes.InvalidParams, `Not a checkpoint of a working set: ${params.channel}`);
		}
		const tracked = this._changesets.openTrackedSessionDatabases(parsed.ownerUri);
		try {
			for (const { chat, db } of tracked.sources) {
				const files = new Map<string, IFileEditRecord[]>();
				for (const record of await db.getAllFileEdits()) {
					const key = getFileEditResourceKey(toFileEditResource(record.filePath));
					files.set(key, [...files.get(key) ?? [], record]);
				}
				let changed = false;
				for (const records of files.values()) {
					try {
						changed = await this._restoreFile(db, records, checkpoint) || changed;
					} catch (error) {
						this._logService.warn(`[AgentHostRestoreChangesOperationHandler] Could not restore the changes to ${records[0].filePath}`, error);
					}
				}
				if (changed) {
					this._changesets.onFileEditsAccepted(chat);
				}
			}
		} finally {
			tracked.dispose();
		}
		return {};
	}

	private async _restoreFile(db: ISessionDatabase, records: readonly IFileEditRecord[], { turns, count }: ICheckpointMeta): Promise<boolean> {
		// A renamed file's records span more than one path.
		if (records.some(record => record.kind === FileEditKind.Rename)) {
			return false;
		}
		// Turns that the client doesn't know are older than those it does.
		const turnOf = (record: IFileEditRecord) => turns.indexOf(record.turnId);
		const last = count - 1;
		const kept: IFileEditRecord[] = [];
		let next: IFileEditRecord | undefined;
		let latestTurn = -1;
		let affected = false;
		for (const record of records) {
			const turn = turnOf(record);
			if (isFileEditAcceptRecord(record)) {
				// One that follows edits of a later turn is from an earlier restore.
				if ((turn < last || turn === -1) && turn >= latestTurn) {
					kept.push(record);
				} else {
					affected = true;
				}
				continue;
			}
			latestTurn = Math.max(latestTurn, turn);
			if (turn > last) {
				next ??= record;
			} else {
				kept.push(record);
			}
			affected ||= turn >= last && turn >= 0;
		}
		if (!affected) {
			return false;
		}
		let contents: IWorkingSetFileContents | undefined;
		if (kept.length) {
			contents = await computeWorkingSetFileContents(db, kept.slice(Math.max(kept.findLastIndex(isFileEditAcceptRecord), 0)), this._diffComputeService);
		}
		const current = next ? await this._readStart(db, next) : contents?.current ?? (kept.length ? await readFileEditEndContent(db, kept[kept.length - 1]) : undefined);
		const isChanged = contents && !fileEditContentEquals(contents.baseline, contents.current);
		const record = createFileEditBaselineRecord(last >= 0 ? turns[last] : records[0].turnId, records[0].filePath, isChanged ? contents?.baseline : current, current);
		await db.storeFileEdits([record]);
		return true;
	}

	private async _readStart(db: ISessionDatabase, record: IFileEditRecord): Promise<Uint8Array | undefined> {
		return record.kind === FileEditKind.Create ? undefined : (await db.readFileEditContent(record.toolCallId, record.filePath))?.beforeContent ?? new Uint8Array();
	}
}

/** Offers {@link AgentHostRestoreChangesOperationHandler} on Working Set changesets. */
export class AgentHostRestoreChangesOperationContribution extends Disposable implements IChangesetOperationContribution {

	constructor(
		@IInstantiationService private readonly _instantiationService: IInstantiationService,
	) {
		super();
	}

	registerHandlers(registry: IChangesetOperationRegistry): IDisposable {
		return registry.registerChangesetOperationHandler(AGENT_HOST_RESTORE_CHANGES_OPERATION_ID, this._instantiationService.createInstance(AgentHostRestoreChangesOperationHandler));
	}

	getOperations({ changesetKind }: IChangesetOperationContext): ChangesetOperation[] {
		return changesetKind !== ChangesetKind.WorkingSet ? [] : [{
			id: AGENT_HOST_RESTORE_CHANGES_OPERATION_ID,
			label: localize('agentHost.changeset.restoreChanges', "Restore Changes"),
			scopes: [ChangesetOperationScope.Changeset],
			status: ChangesetOperationStatus.Idle,
		}];
	}
}
