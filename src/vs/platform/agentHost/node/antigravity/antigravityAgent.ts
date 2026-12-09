/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { execFile } from 'child_process';
import { promises, readFileSync } from 'fs';
import { homedir, tmpdir } from 'os';
import { promisify } from 'util';
import { DeferredPromise, raceTimeout, Sequencer, timeout } from '../../../../base/common/async.js';
import { CancellationError } from '../../../../base/common/errors.js';
import { Emitter, Event } from '../../../../base/common/event.js';
import { Disposable, MutableDisposable } from '../../../../base/common/lifecycle.js';
import { equals } from '../../../../base/common/objects.js';
import { observableValue } from '../../../../base/common/observable.js';
import { isEqualOrParent } from '../../../../base/common/extpath.js';
import { basename, dirname, join, normalize } from '../../../../base/common/path.js';
import { isLinux, isMacintosh, isWindows } from '../../../../base/common/platform.js';
import { URI } from '../../../../base/common/uri.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { findExecutable } from '../../../../base/node/processes.js';
import { localize } from '../../../../nls.js';
import { IInstantiationService } from '../../../instantiation/common/instantiation.js';
import { ILogService } from '../../../log/common/log.js';
import { AgentPermissionKind, AgentSession, ANTIGRAVITY_AGENT_PROVIDER_ID, resolveAgentChatContext, type AgentChatMigrationResult, type AgentChatOperationContext, type AgentSignal, type IActiveClient, type IAgent, type IAgentChatContext, type IAgentChatDataChange, type IAgentChatMetadata, type IAgentChats, type IAgentCreateChatOptions, type IAgentCreateChatResult, type IAgentDescriptor, type IAgentDiscoveredChat, type IAgentMaterializeChatEvent, type IAgentModelInfo, type IAgentResolveChatConfigParams } from '../../common/agent.js';
import { DEFAULT_AGENT_ACCOUNT_ID, type IAgentAccount, type IAgentAccountsInfo } from '../../common/agentAccounts.js';
import { deriveLegacyDefaultChat } from '../../common/agentHostLegacyDefaultChat.js';
import { createSchema, platformSessionSchema, schemaProperty, type AutoApproveLevel, type ISchemaProperty, type SessionMode } from '../../common/agentHostSchema.js';
import { toToolCallMeta } from '../../common/meta/agentToolCallMeta.js';
import { getReasoningEffortDescription, getReasoningEffortLabel } from '../../common/reasoningEffort.js';
import { SessionConfigKey } from '../../common/sessionConfigKeys.js';
import { ISessionDataService } from '../../common/sessionDataService.js';
import type { ResolveSessionConfigResult, SessionConfigCompletionsResult } from '../../common/state/protocol/commands.js';
import { MessageAttachmentKind, MessageKind, ToolCallContributorKind, type ConfigSchema, type MessageAttachment, type ModelSelection, type ProtectedResourceMetadata, type ToolCallContributor, type ToolDefinition } from '../../common/state/protocol/state.js';
import { ActionType, type ChatAction } from '../../common/state/sessionActions.js';
import { createErrorResponsePart, ResponsePartKind, ToolCallConfirmationReason, ToolCallStatus, ToolResultContentType, TurnState, type ClientPluginCustomization, type Customization, type ResponsePart, type ToolCallResult, type ToolResultContent, type Turn, type UsageInfo } from '../../common/state/sessionState.js';
import { ActiveClientToolSet, structuralToolsEqual } from '../activeClientState.js';
import { IAgentConfigurationService } from '../agentConfigurationService.js';
import { convertToolCallResult } from '../claude/clientTools/claudeClientToolResult.js';
import { AgentAccountChannel, getAgentCliEnvironment } from '../shared/agentAccounts.js';
import { parseAntigravityQuota, type IAntigravityQuota } from './antigravityQuota.js';
import { ANTIGRAVITY_CREDENTIAL, deleteKeychainItem, readKeychainItem, savedAntigravityCredential, writeKeychainItem } from './antigravityCredentials.js';
import { ClientToolCalls } from '../shared/clientToolCalls.js';
import { FileEditTracker } from '../shared/fileEditTracker.js';
import { AntigravityAcpClient, type AcpPermissionOutcome, type IAcpPermissionRequest, type IAcpSessionUpdate, type IAcpToolCall } from './antigravityAcpClient.js';
import { AntigravityToolServer, isClientToolServerName } from './antigravityToolServer.js';

/** The session database key of a chat's finished turns. */
const TURNS_METADATA_KEY = 'antigravity.turns';

/** How long a cancelled turn may take to end before the next one starts anyway. */
const CANCEL_TIMEOUT_MS = 5_000;

/** How often the quota is read at most after turns, as the CLI reads it over the network. */
const QUOTA_READ_INTERVAL_MS = 60_000;

/** How long Antigravity may take to report a call of a client's tool that it made. */
const CLIENT_TOOL_REPORT_TIMEOUT_MS = 5_000;

/** Tool output kept in the transcript. */
const MAX_TOOL_OUTPUT_LENGTH = 50_000;

/** How much of a truncated chat is repeated to the session that continues it. */
const MAX_TRANSCRIPT_LENGTH = 100_000;

/** The Antigravity CLI on this machine, if it is installed. */
export async function findAntigravityExecutable(): Promise<string | undefined> {
	return await findExecutable('agy') ?? findExecutable(join(homedir(), '.gemini', 'bin', isWindows ? 'agy.exe' : 'agy'));
}

/** The key of a model's effort in `ModelSelection.config`. */
const EFFORT_CONFIG_KEY = 'thinkingLevel';

/** The efforts in the ids of the CLI's models, from least to most. */
const EFFORTS = ['low', 'medium', 'high', 'xhigh'];

interface IModelGroup {
	readonly id: string;
	readonly name: string;
	readonly efforts: string[];
}

/**
 * The CLI lists a model once for each effort, e.g. `gemini-4-neon-low` named "Gemini 4 Neon (Low)".
 * Makes these one model, and lists Google's own models first, as clients select the first one.
 */
function groupModels(models: readonly { readonly id: string; readonly name: string }[]): IModelGroup[] {
	const groups = new Map<string, IModelGroup>();
	for (const { id, name } of models) {
		const effort = EFFORTS.find(effort => id.endsWith(`-${effort}`) && name.toLowerCase().endsWith(` (${effort})`));
		const groupId = effort ? id.slice(0, -effort.length - 1) : id;
		let group = groups.get(groupId);
		if (!group) {
			group = { id: groupId, name: effort ? name.slice(0, -effort.length - 3) : name, efforts: [] };
			groups.set(groupId, group);
		}
		if (effort) {
			group.efforts.push(effort);
		}
	}
	for (const group of groups.values()) {
		group.efforts.sort((a, b) => EFFORTS.indexOf(a) - EFFORTS.indexOf(b));
	}
	const isGoogle = (group: IModelGroup) => group.id.startsWith('gemini');
	return [...groups.values()].sort((a, b) => Number(isGoogle(b)) - Number(isGoogle(a)));
}

function createEffortSchema(efforts: readonly string[]): ConfigSchema {
	return {
		type: 'object',
		properties: {
			[EFFORT_CONFIG_KEY]: {
				type: 'string',
				title: localize('antigravity.effort', "Effort Level"),
				description: localize('antigravity.effortDescription', "Controls how much reasoning effort the model uses."),
				enum: [...efforts],
				enumLabels: efforts.map(getReasoningEffortLabel),
				enumDescriptions: efforts.map(effort => getReasoningEffortDescription(effort) ?? ''),
				default: efforts.includes('high') ? 'high' : efforts[efforts.length - 1],
			},
		},
	};
}

/** Drops values this agent can't honor from a platform enum property. */
function restrictEnum<T extends string>(property: ISchemaProperty<T>, ...removed: T[]): ISchemaProperty<T> {
	const base = property.protocol;
	const keep = (_: unknown, index: number) => !removed.includes(base.enum![index] as T);
	return schemaProperty<T>({
		...base,
		enum: base.enum?.filter(keep),
		enumLabels: base.enumLabels?.filter(keep),
		enumDescriptions: base.enumDescriptions?.filter(keep),
	});
}

const sessionConfigSchema = createSchema({
	[SessionConfigKey.Mode]: restrictEnum<SessionMode>(platformSessionSchema.definition[SessionConfigKey.Mode], 'autopilot'),
	// `assisted` needs a reviewer model, which Antigravity doesn't provide.
	[SessionConfigKey.AutoApprove]: restrictEnum<AutoApproveLevel>(platformSessionSchema.definition[SessionConfigKey.AutoApprove], 'assisted'),
	[SessionConfigKey.Permissions]: platformSessionSchema.definition[SessionConfigKey.Permissions],
	[SessionConfigKey.SensitiveEditLocations]: platformSessionSchema.definition[SessionConfigKey.SensitiveEditLocations],
});

/** What the host persists for a chat, so it can continue after a restart. */
interface IProviderData {
	/** Empty after the chat was truncated, until its next message starts a session that continues from the turns that were kept. */
	readonly sessionId: string;
	readonly startTime: number;
	readonly modifiedTime: number;
	readonly workingDirectories: readonly string[];
	readonly title?: string;
	readonly model?: ModelSelection;
}

/** A conversation the Antigravity CLI keeps, as `session/list` lists it. */
interface IListedSession {
	readonly sessionId: string;
	readonly cwd?: string;
	readonly title?: string;
	readonly updatedAt?: string;
}

interface IToolCall {
	info: IAcpToolCall;
	/** Files the call edits, and when their content before the edit has been read. */
	readonly editPaths: readonly string[];
	readonly input: unknown;
	readonly snapshot: Promise<unknown>;
	/** The client that runs the call, if it is a call of one of its tools. */
	readonly clientId: string | undefined;
	/** Whether Antigravity called the client's tool, after it reported the call. */
	claimed: boolean;
	done: boolean;
}

interface ITurn {
	readonly id: string;
	readonly prompt: string;
	readonly attachments: readonly MessageAttachment[] | undefined;
	readonly startTime: number;
	readonly parts: ResponsePart[];
	readonly toolCalls: Map<string, IToolCall>;
	/** Handles what the agent reports in order, as file edits are read asynchronously. */
	readonly updates: Sequencer;
	readonly cancelled: DeferredPromise<void>;
	/** Whether this turn's prompt was sent, so that session updates are its own. */
	running: boolean;
}

class AntigravityChat extends Disposable {
	data: IProviderData | undefined;
	model: ModelSelection | undefined;
	title: string | undefined;
	readonly startTime = Date.now();

	/** The process in which the chat's session is loaded, and what was last set on it. */
	loadedIn: AntigravityAcpClient | undefined;
	loadedDirectories = '';
	loadedModel: string | undefined;
	loadedMode: string | undefined;
	loadedTools: readonly ToolDefinition[] = [];

	readonly clientToolCalls = new ClientToolCalls();

	/** Whether the next prompt has to tell the new session what was said before. */
	continuesTurns = false;

	readonly sends = new Sequencer();
	readonly turns = new Set<ITurn>();
	readonly editTracker: FileEditTracker;

	constructor(
		readonly resource: URI,
		readonly context: Pick<IAgentChatContext, 'resource' | 'owner'>,
		@IInstantiationService instantiationService: IInstantiationService,
	) {
		super();
		this.editTracker = this._register(instantiationService.createInstance(FileEditTracker, { storage: context.resource, chat: resource }, () => context.owner.get().toString(), ANTIGRAVITY_AGENT_PROVIDER_ID, undefined));
	}

	get runningTurn(): ITurn | undefined {
		return [...this.turns].find(turn => turn.running);
	}
}

/** Signs in to another Google account, which replaces the one the CLI is signed in to, as it keeps only one. */
/**
 * The accounts of Antigravity. Its CLI is signed in to one account at a time. On macOS, where that sign-in is an item of
 * the keychain, the sign-ins of the other accounts are kept next to it, so that each can be used again without signing in.
 */
class AntigravityAccount extends AgentAccountChannel {

	private readonly _file = join(homedir(), '.vscode-agent-accounts', ANTIGRAVITY_AGENT_PROVIDER_ID, 'accounts.json');
	private readonly _multiple = isMacintosh;
	private readonly _accounts: IAgentAccount[];
	private _active: string;

	constructor(
		private readonly _checkCanChange: () => void,
		private readonly _getClient: () => Promise<AntigravityAcpClient>,
		private readonly _stopClient: () => void,
		private readonly _refreshModels: () => Promise<void>,
		@IAgentConfigurationService configurationService: IAgentConfigurationService,
		@ILogService logService: ILogService,
	) {
		super(ANTIGRAVITY_AGENT_PROVIDER_ID, configurationService, logService);
		const stored = this._multiple ? this._read() : undefined;
		this._accounts = [{ id: DEFAULT_AGENT_ACCOUNT_ID }];
		for (const account of stored?.accounts ?? []) {
			if (account.id === DEFAULT_AGENT_ACCOUNT_ID) {
				this._accounts[0] = account;
			} else {
				this._accounts.push(account);
			}
		}
		this._active = this._accounts.some(account => account.id === stored?.active) ? stored!.active : DEFAULT_AGENT_ACCOUNT_ID;
		this._publish();
	}

	protected _getAccounts(): Pick<IAgentAccountsInfo, 'multiple' | 'accounts' | 'active'> {
		return { multiple: this._multiple, accounts: [...this._accounts], active: this._active };
	}

	private get _index(): number {
		return this._accounts.findIndex(account => account.id === this._active);
	}

	get label(): string | undefined {
		return this._accounts[this._index].label;
	}

	/** Shows what is known about the account in use. The quota is kept while it is read again. */
	describe(label: string | undefined, quota?: IAntigravityQuota): void {
		const account = this._accounts[this._index];
		const same = label === account.label;
		const plan = quota ? quota.plan : same ? account.plan : undefined;
		const limits = quota ? quota.limits : same ? account.limits : undefined;
		if (same && plan === account.plan && equals(limits, account.limits)) {
			return;
		}
		this._accounts[this._index] = { id: account.id, label, plan, limits };
		// Signing in again to an account that was kept replaces it
		const duplicate = label ? this._accounts.findIndex(other => other.id !== account.id && other.id !== DEFAULT_AGENT_ACCOUNT_ID && other.label === label) : -1;
		if (duplicate !== -1) {
			const [removed] = this._accounts.splice(duplicate, 1);
			deleteKeychainItem(savedAntigravityCredential(removed.id)).catch(error => this._logService.warn('[Antigravity] Failed to forget an account', error));
		}
		if (!same || plan !== account.plan || duplicate !== -1) {
			this._write().catch(error => this._logService.warn('[Antigravity] Failed to save the accounts', error));
		}
		this._publish();
	}

	protected async _signIn(): Promise<void> {
		this._checkCanChange();
		if (this._multiple) {
			// Keeps the account in use, without signing out of it, which would end its sign-in for good
			await this._saveCredential();
			await deleteKeychainItem(ANTIGRAVITY_CREDENTIAL);
			this._stopClient();
		}
		const client = await this._getClient();
		try {
			if (!this._multiple) {
				// Signing out again fails when an earlier sign-in was not completed.
				await client.request('logout', {}).catch(error => this._logService.warn('[Antigravity] Failed to sign out', error));
			}
			await client.request('authenticate', { methodId: 'oauth-personal' });
		} catch (error) {
			if (this._multiple) {
				await this._restoreCredential(this._active).catch(restoreError => this._logService.warn('[Antigravity] Failed to keep using the account', restoreError));
			}
			throw error;
		} finally {
			// The sessions load again in a process that starts with the new account.
			this._stopClient();
		}
		if (this._multiple) {
			const id = generateUuid();
			this._accounts.push({ id });
			this._active = id;
			await this._write();
		}
		await this._refreshModels();
	}

	protected _cancelSignIn(): void {
		this._stopClient();
	}

	protected async _use(id: string): Promise<void> {
		if (id === this._active) {
			return;
		}
		if (!this._accounts.some(account => account.id === id)) {
			throw new Error(localize('antigravity.unknownAccount', "This account is no longer available."));
		}
		this._checkCanChange();
		await this._saveCredential();
		if (!await this._restoreCredential(id)) {
			throw new Error(localize('antigravity.accountSignedOut', "This account is signed out. Remove it, then sign in to it again."));
		}
		this._active = id;
		await this._write();
		this._stopClient();
		await this._refreshModels();
	}

	protected async _remove(id: string): Promise<void> {
		const index = this._accounts.findIndex(account => account.id === id);
		if (index === -1 || id === DEFAULT_AGENT_ACCOUNT_ID) {
			return;
		}
		if (id === this._active) {
			await this._use(DEFAULT_AGENT_ACCOUNT_ID);
		}
		await deleteKeychainItem(savedAntigravityCredential(id));
		this._accounts.splice(this._accounts.findIndex(account => account.id === id), 1);
		await this._write();
	}

	/** Keeps the sign-in of the account in use, which the CLI may have renewed. */
	private async _saveCredential(): Promise<void> {
		const secret = await readKeychainItem(ANTIGRAVITY_CREDENTIAL);
		if (secret !== undefined) {
			await writeKeychainItem(savedAntigravityCredential(this._active), secret);
		}
	}

	/** Signs the CLI in to an account that was kept. Returns whether it was. */
	private async _restoreCredential(id: string): Promise<boolean> {
		const secret = await readKeychainItem(savedAntigravityCredential(id));
		if (secret !== undefined) {
			await writeKeychainItem(ANTIGRAVITY_CREDENTIAL, secret);
		}
		return secret !== undefined;
	}

	private _read(): { readonly active: string; readonly accounts: readonly IAgentAccount[] } | undefined {
		try {
			// A tiny file, read once, before the agent starts: it must not run with another account meanwhile.
			// eslint-disable-next-line local/code-no-sync-fs
			const { active, accounts } = JSON.parse(readFileSync(this._file, 'utf8'));
			if (typeof active === 'string' && Array.isArray(accounts)) {
				return { active, accounts: accounts.filter(account => typeof account?.id === 'string' && /^[\w-]+$/.test(account.id)) };
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
				this._logService.warn('[Antigravity] Ignoring invalid accounts', error);
			}
		}
		return undefined;
	}

	private async _write(): Promise<void> {
		await promises.mkdir(dirname(this._file), { recursive: true, mode: 0o700 });
		await promises.writeFile(this._file, JSON.stringify({ active: this._active, accounts: this._accounts.map(account => ({ id: account.id, label: account.label, plan: account.plan })) }, undefined, '\t'), { mode: 0o600 });
	}
}

/**
 * Runs Google Antigravity as an agent host provider, over the Agent Client
 * Protocol its CLI serves. Antigravity edits files on disk itself; their
 * contents before and after each edit are recorded with a {@link FileEditTracker},
 * so the edits can be kept or undone in the editor like those of other agents.
 */
export class AntigravityAgent extends Disposable implements IAgent {

	readonly id = ANTIGRAVITY_AGENT_PROVIDER_ID;
	readonly agentHostCapabilities = { workspaceConversion: false };

	private readonly _models = observableValue<readonly IAgentModelInfo[]>(this, []);
	readonly models = this._models;

	private readonly _onDidChatProgress = this._register(new Emitter<AgentSignal>());
	readonly onDidChatProgress = this._onDidChatProgress.event;
	private readonly _onDidMaterializeChat = this._register(new Emitter<IAgentMaterializeChatEvent>());
	readonly onDidMaterializeChat = this._onDidMaterializeChat.event;
	private readonly _onDidChangeChatData = this._register(new Emitter<IAgentChatDataChange>());
	readonly onDidChangeChatData = this._onDidChangeChatData.event;
	readonly onDidSpawnChat = Event.None;
	private readonly _onDidDiscoverChats = this._register(new Emitter<readonly IAgentDiscoveredChat[]>());
	readonly onDidDiscoverChats = this._onDidDiscoverChats.event;
	/** The conversations the CLI keeps, by session id. Listed once per process. */
	private _listedSessions: Promise<ReadonlyMap<string, IListedSession>> | undefined;
	/** The updates of the conversations being replayed, by session id. */
	private readonly _replays = new Map<string, IAcpSessionUpdate[]>();

	private readonly _chats = new Map<string, AntigravityChat>();
	private readonly _permissions = new Map<string, { readonly chat: AntigravityChat; readonly answer: DeferredPromise<boolean | undefined> }>();
	private readonly _client = this._register(new MutableDisposable<AntigravityAcpClient>());
	private _clientReady: Promise<AntigravityAcpClient> | undefined;
	private readonly _account: AntigravityAccount;
	private readonly _toolServer: AntigravityToolServer;
	/** When {@link _readQuota} last ran. */
	private _lastQuotaRead = 0;

	/** The tools of the clients of each chat. Clients can set them before the chat is created. */
	private readonly _clientTools = new Map<string, ActiveClientToolSet>();

	constructor(
		private readonly _executable: string,
		@ILogService private readonly _logService: ILogService,
		@IInstantiationService private readonly _instantiationService: IInstantiationService,
		@ISessionDataService private readonly _sessionDataService: ISessionDataService,
		@IAgentConfigurationService private readonly _configurationService: IAgentConfigurationService,
	) {
		super();
		this._toolServer = this._register(this._instantiationService.createInstance(AntigravityToolServer, (sessionId, name, args) => this._callClientTool(sessionId, name, args)));
		this._account = this._register(new AntigravityAccount(
			() => {
				if ([...this._chats.values()].some(chat => chat.turns.size)) {
					throw new Error(localize('antigravity.accountBusy', "Wait until Antigravity has finished, then change the account."));
				}
			},
			() => this._getClient(),
			() => {
				this._client.clear();
				this._clientReady = undefined;
			},
			() => this.refreshModels(),
			this._configurationService,
			this._logService,
		));
		void this.refreshModels();
	}

	getDescriptor(): IAgentDescriptor {
		return {
			provider: this.id,
			displayName: 'Antigravity',
			description: localize('antigravity.description', "Google Antigravity agent, using your Antigravity account"),
		};
	}

	async refreshModels(): Promise<void> {
		try {
			const { stdout, email } = await this._listModels();
			this._account.describe(email);
			if (email) {
				// Not awaited, as the models don't depend on it
				this._readQuota(email);
			}
			const models = stdout.split(/\r?\n/).map(line => line.split('\t')).filter(columns => columns.length === 2);
			if (models.length) {
				this._models.set(groupModels(models.map(([id, name]) => ({ id: id.trim(), name: name.trim() }))).map((model): IAgentModelInfo => ({
					provider: this.id,
					id: model.id,
					name: model.name,
					supportsVision: true,
					...(model.efforts.length ? { configSchema: createEffortSchema(model.efforts) } : {}),
				})), undefined);
			}
		} catch (error) {
			this._logService.warn('[Antigravity] Failed to list models', error);
		}
	}

	/** Runs a command of the CLI that prints its result. */
	private async _runCli(...args: string[]): Promise<string> {
		return (await promisify(execFile)(this._executable, args, { env: getAgentCliEnvironment(), timeout: 60_000 })).stdout;
	}

	/** Lists the models. The CLI tells the account it used for that only in its log. */
	private async _listModels(): Promise<{ readonly stdout: string; readonly email: string | undefined }> {
		const directory = await promises.mkdtemp(join(tmpdir(), 'vscode-antigravity-'));
		try {
			const log = join(directory, 'cli.log');
			const stdout = await this._runCli('--log-file', log, 'models');
			const email = /applyAuthResult: email=(?<email>[^\s,]+@[^\s,]+)/.exec(await promises.readFile(log, 'utf8').catch(() => ''))?.groups?.email;
			return { stdout, email };
		} finally {
			await promises.rm(directory, { recursive: true, force: true });
		}
	}

	private _readQuota(email: string): void {
		this._lastQuotaRead = Date.now();
		this._runCli('usage').then(
			output => {
				// The account may have changed while the quota was read.
				if (this._account.label === email) {
					this._account.describe(email, parseAntigravityQuota(output));
				}
			},
			error => this._logService.warn('[Antigravity] Failed to read the quota', error),
		);
	}

	/** Reads the quota again, as a turn used some, but not more often than {@link QUOTA_READ_INTERVAL_MS}. */
	private _readQuotaAfterTurn(): void {
		const email = this._account.label;
		if (email && Date.now() - this._lastQuotaRead >= QUOTA_READ_INTERVAL_MS) {
			this._readQuota(email);
		}
	}

	/** The id the CLI has for a model at the effort selected for it. */
	private _getCliModel(selection: ModelSelection): string {
		const effort = this._models.get().find(model => model.id === selection.id)?.configSchema?.properties[EFFORT_CONFIG_KEY];
		if (!effort) {
			return selection.id;
		}
		const selected = selection.config?.[EFFORT_CONFIG_KEY];
		return `${selection.id}-${typeof selected === 'string' && effort.enum?.includes(selected) ? selected : effort.default}`;
	}

	// #region Process

	private _getClient(): Promise<AntigravityAcpClient> {
		if (!this._clientReady) {
			const client = this._client.value = this._instantiationService.createInstance(AntigravityAcpClient, this._executable, {
				onSessionUpdate: (sessionId, update) => this._onSessionUpdate(sessionId, update),
				onPermissionRequest: request => this._onPermissionRequest(request),
			});
			const ready = this._clientReady = client.initialize().then(() => client);
			const reset = () => {
				if (this._clientReady === ready) {
					this._clientReady = undefined;
				}
			};
			Event.once(client.onDidExit)(reset);
			ready.catch(reset);
		}
		return this._clientReady;
	}

	/** Loads the chat's Antigravity session into the process, creating it for a new chat. */
	private async _loadSession(chat: AntigravityChat, directories: readonly URI[]): Promise<AntigravityAcpClient> {
		const client = await this._getClient();
		const [cwd, ...additionalDirectories] = directories.map(directory => directory.fsPath);
		const key = JSON.stringify(directories.map(directory => directory.fsPath));
		const tools = this._clientTools.get(chat.resource.toString())?.merged() ?? [];
		if (chat.loadedIn === client && chat.loadedDirectories === key && structuralToolsEqual(chat.loadedTools, tools)) {
			return client;
		}
		const params = { cwd, additionalDirectories, mcpServers: tools.length ? [await this._toolServer.serve(tools)] : [] };
		if (chat.data?.sessionId) {
			await client.request('session/resume', { ...params, sessionId: chat.data.sessionId });
			chat.data = { ...chat.data, workingDirectories: directories.map(directory => directory.toString()) };
		} else {
			const { sessionId } = await client.request<{ sessionId: string }>('session/new', params);
			await this._recordOwnedSession(sessionId);
			const truncated = chat.data;
			chat.data = { sessionId, startTime: truncated?.startTime ?? chat.startTime, modifiedTime: Date.now(), workingDirectories: directories.map(directory => directory.toString()), model: chat.model, title: chat.title };
			if (truncated) {
				chat.continuesTurns = true;
				this._saveData(chat);
			} else {
				this._onDidMaterializeChat.fire({ chat: chat.resource, result: { providerData: JSON.stringify(chat.data) }, workingDirectories: directories, project: undefined });
			}
		}
		chat.loadedIn = client;
		chat.loadedDirectories = key;
		chat.loadedTools = tools;
		chat.loadedModel = chat.loadedMode = undefined;
		return client;
	}

	// #endregion

	// #region Chats

	readonly chats: IAgentChats = {
		createChat: async (chat, context, options) => this._createChat(chat, context, options),
		disposeChat: async chat => this._releaseChat(chat),
		releaseChat: async chat => this._releaseChat(chat),
		sendMessage: (chat, prompt, directories, attachments, turnId, _senderClientId, clientTypeOrContext, context) => {
			const operationContext = context ?? (typeof clientTypeOrContext === 'string' ? undefined : clientTypeOrContext);
			return this._sendMessage(chat, prompt, directories === undefined || URI.isUri(directories) ? (directories ? [directories] : []) : directories, attachments, turnId ?? generateUuid(), operationContext);
		},
		abort: async chat => this._abort(this._chats.get(chat.toString())),
		getModel: chat => this._chats.get(chat.toString())?.model,
		changeModel: async (chat, model, context) => {
			const entry = this._getOrCreateChat(chat, context);
			entry.model = model;
			this._saveData(entry);
		},
		changeAgent: async () => { },
		getMessages: (chat, context) => this._getMessages(chat, context),
	};

	private _getOrCreateChat(chat: URI, context: AgentChatOperationContext): AntigravityChat {
		let entry = this._chats.get(chat.toString());
		if (!entry) {
			const { resource, owner } = resolveAgentChatContext(context, chat);
			entry = this._instantiationService.createInstance(AntigravityChat, chat, { resource, owner });
			this._chats.set(chat.toString(), entry);
		}
		return entry;
	}

	private _createChat(chat: URI, context: AgentChatOperationContext, options: IAgentCreateChatOptions | undefined): IAgentCreateChatResult {
		if (options?.fork || options?.importConversation) {
			throw new Error(localize('antigravity.noFork', "Antigravity can't continue another conversation."));
		}
		const entry = this._getOrCreateChat(chat, context);
		entry.model ??= options?.model;
		return {
			project: options?.project,
			resolvedWorkingDirectory: options?.workingDirectories?.[0],
			// The Antigravity session is created with the first message.
			...(entry.data ? { providerData: JSON.stringify(entry.data) } : { provisional: true }),
		};
	}

	async materializeChat(chat: URI, context: URI | IAgentChatContext, providerData: string | undefined): Promise<void> {
		const entry = this._getOrCreateChat(chat, context);
		const data = this._parseData(providerData);
		if (data && !entry.data) {
			entry.data = data;
			entry.model = data.model;
			entry.title = data.title;
		}
	}

	private _parseData(providerData: string | undefined): IProviderData | undefined {
		try {
			const data: IProviderData | undefined = providerData ? JSON.parse(providerData) : undefined;
			return typeof data?.sessionId === 'string' ? data : undefined;
		} catch {
			this._logService.warn('[Antigravity] Ignoring invalid chat data');
			return undefined;
		}
	}

	private _saveData(chat: AntigravityChat): void {
		if (chat.data) {
			chat.data = { ...chat.data, model: chat.model, title: chat.title };
			this._onDidChangeChatData.fire({ chat: chat.resource, providerData: JSON.stringify(chat.data) });
		}
	}

	private _releaseChat(resource: URI): void {
		const chat = this._chats.get(resource.toString());
		if (!chat) {
			return;
		}
		this._abort(chat);
		this._chats.delete(resource.toString());
		if (chat.data?.sessionId) {
			chat.loadedIn?.request('session/close', { sessionId: chat.data.sessionId }).catch(error => this._logService.trace('[Antigravity] Failed to close session', error));
		}
		chat.dispose();
	}

	private _abort(chat: AntigravityChat | undefined): void {
		if (!chat) {
			return;
		}
		if (chat.runningTurn && chat.data) {
			chat.loadedIn?.notify('session/cancel', { sessionId: chat.data.sessionId });
		}
		for (const turn of chat.turns) {
			turn.cancelled.complete();
		}
		for (const permission of this._permissions.values()) {
			if (permission.chat === chat) {
				permission.answer.complete(undefined);
			}
		}
		chat.clientToolCalls.cancelAll();
	}

	private _sendMessage(resource: URI, prompt: string, directories: readonly URI[], attachments: readonly MessageAttachment[] | undefined, turnId: string, context: AgentChatOperationContext | undefined): Promise<void> {
		const chat = context ? this._getOrCreateChat(resource, context) : this._chats.get(resource.toString());
		if (!chat) {
			return Promise.reject(new Error(`Unknown chat: ${resource.toString()}`));
		}
		const turn: ITurn = { id: turnId, prompt, attachments, startTime: Date.now(), parts: [], toolCalls: new Map(), updates: new Sequencer(), cancelled: new DeferredPromise(), running: false };
		const launchDirectories = context && !URI.isUri(context) ? context.launchWorkingDirectories : undefined;
		const roots = directories.length ? directories : launchDirectories?.length ? launchDirectories : [URI.file(homedir())];
		chat.turns.add(turn);
		return chat.sends.queue(() => this._runTurn(chat, turn, roots)).finally(() => chat.turns.delete(turn));
	}

	private async _runTurn(chat: AntigravityChat, turn: ITurn, directories: readonly URI[]): Promise<void> {
		try {
			this._throwIfCancelled(turn);
			const client = await this._loadSession(chat, directories);
			const sessionId = chat.data!.sessionId;
			const model = chat.model && this._getCliModel(chat.model);
			if (model && model !== chat.loadedModel) {
				await client.request('session/set_model', { sessionId, modelId: model });
				chat.loadedModel = model;
			}
			const target = { session: chat.context.owner.get().toString(), chat: chat.resource.toString() };
			// Besides planning, always the mode that asks: the host then decides what needs approval, and
			// files can be read before they are edited.
			const mode = this._configurationService.getChatEffectiveValue(target, platformSessionSchema, SessionConfigKey.Mode) === 'plan' ? 'plan' : 'default';
			if (mode !== chat.loadedMode) {
				await client.request('session/set_mode', { sessionId, modeId: mode });
				chat.loadedMode = mode;
			}
			this._throwIfCancelled(turn);

			turn.running = true;
			const prompt = toAcpPrompt(turn.prompt, turn.attachments);
			if (chat.continuesTurns) {
				const turns = await this._readTurns(chat.context.resource);
				if (turns.length) {
					prompt.unshift({ type: 'text', text: toTranscript(turns) });
				}
				this._throwIfCancelled(turn);
				chat.continuesTurns = false;
			}
			const request = client.request<{ usage?: { inputTokens?: number; outputTokens?: number; cachedReadTokens?: number } }>('session/prompt', { sessionId, prompt });
			const timedOut = turn.cancelled.p.then(() => raceTimeout(request.catch(() => undefined), CANCEL_TIMEOUT_MS));
			const result = await Promise.race([request, timedOut]);
			await turn.updates.queue(async () => { });
			this._throwIfCancelled(turn);

			await this._releaseEdits(chat, turn);
			const usage: UsageInfo | undefined = result?.usage && { inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens, cacheReadTokens: result.usage.cachedReadTokens, model: chat.model?.id };
			await this._finishTurn(chat, turn, TurnState.Complete, usage);
			if (usage) {
				this._fire(chat, turn, { type: ActionType.ChatUsage, turnId: turn.id, usage });
			}
			turn.running = false;
			this._fire(chat, turn, { type: ActionType.ChatTurnComplete, turnId: turn.id, duration: Date.now() - turn.startTime });
			this._readQuotaAfterTurn();
		} catch (error) {
			await this._releaseEdits(chat, turn);
			if (turn.cancelled.isSettled) {
				await this._finishTurn(chat, turn, TurnState.Cancelled, undefined);
				return;
			}
			const message = /auth|log ?in|sign ?in/i.test(String(error))
				? localize('antigravity.signIn', "Antigravity needs you to sign in. Run `agy` in a terminal, sign in, and try again. ({0})", String(error))
				: error instanceof Error ? error.message : String(error);
			turn.parts.push(createErrorResponsePart({ errorType: 'AntigravityError', message }));
			await this._finishTurn(chat, turn, TurnState.Error, undefined);
			// The host reports a rejected send as the turn's error.
			throw new Error(message);
		} finally {
			turn.running = false;
			chat.clientToolCalls.cancelAll();
		}
	}

	private _throwIfCancelled(turn: ITurn): void {
		if (turn.cancelled.isSettled) {
			throw new CancellationError();
		}
	}

	private _fire(chat: AntigravityChat, turn: ITurn, action: ChatAction): void {
		if (!turn.cancelled.isSettled) {
			this._onDidChatProgress.fire({ kind: 'action', resource: chat.resource, action });
		}
	}

	// #endregion

	// #region Transcript

	private async _finishTurn(chat: AntigravityChat, turn: ITurn, state: TurnState, usage: UsageInfo | undefined): Promise<void> {
		const finished: Turn = {
			id: turn.id,
			startedAt: new Date(turn.startTime).toISOString(),
			duration: Date.now() - turn.startTime,
			message: { text: turn.prompt, origin: { kind: MessageKind.User }, attachments: turn.attachments ? [...turn.attachments] : undefined, model: chat.model },
			responseParts: turn.parts,
			usage,
			state,
		};
		try {
			const database = this._sessionDataService.openDatabase(chat.context.resource);
			try {
				await database.object.updateMetadata(TURNS_METADATA_KEY, value => JSON.stringify([...(value ? JSON.parse(value) as Turn[] : []), finished]));
			} finally {
				database.dispose();
			}
		} catch (error) {
			this._logService.error(error, '[Antigravity] Failed to store turn');
		}
		if (chat.data) {
			chat.data = { ...chat.data, modifiedTime: Date.now() };
			this._saveData(chat);
		}
	}

	/** The CLI can't go back within a session, so the chat continues in a new one. */
	truncateChat(resource: URI, turnId: string | undefined, context?: URI | IAgentChatContext): Promise<void> {
		const chat = context ? this._getOrCreateChat(resource, context) : this._chats.get(resource.toString());
		if (!chat) {
			return Promise.reject(new Error(`Unknown chat: ${resource.toString()}`));
		}
		// Queued, so that it happens before a message that is sent right after it.
		return chat.sends.queue(async () => {
			const turns = await this._readTurns(chat.context.resource);
			const index = turnId === undefined ? -1 : turns.findIndex(turn => turn.id === turnId);
			if (turnId !== undefined && index === -1) {
				throw new Error(`Unknown turn: ${turnId}`);
			}
			const database = this._sessionDataService.openDatabase(chat.context.resource);
			try {
				await (turnId === undefined ? database.object.deleteAllTurns() : database.object.deleteTurnsAfter(turnId));
				await database.object.updateMetadata(TURNS_METADATA_KEY, () => JSON.stringify(turns.slice(0, index + 1)));
			} finally {
				database.dispose();
			}
			if (chat.data?.sessionId) {
				chat.loadedIn?.request('session/close', { sessionId: chat.data.sessionId }).catch(error => this._logService.trace('[Antigravity] Failed to close session', error));
				chat.data = { ...chat.data, sessionId: '' };
				chat.loadedIn = undefined;
				this._saveData(chat);
			}
		});
	}

	private async _readTurns(storage: URI): Promise<readonly Turn[]> {
		const database = await this._sessionDataService.tryOpenDatabase(storage);
		try {
			const value = await database?.object.getMetadata(TURNS_METADATA_KEY);
			return value ? JSON.parse(value) as Turn[] : [];
		} finally {
			database?.dispose();
		}
	}

	async getChatMetadata(chat: URI, context: URI | IAgentChatContext, providerData?: string): Promise<IAgentChatMetadata | undefined> {
		const data = this._chats.get(chat.toString())?.data ?? this._parseData(providerData);
		if (!data) {
			const listed = (await this._getListedSessions()).get(AgentSession.id(resolveAgentChatContext(context, chat).owner.get()));
			return listed && toChatMetadata(chat, listed);
		}
		return {
			chat,
			startTime: data.startTime,
			modifiedTime: data.modifiedTime,
			summary: data.title,
			model: data.model,
			workingDirectories: data.workingDirectories.map(directory => URI.parse(directory)),
		};
	}

	// #endregion

	// #region Progress

	private _findChat(sessionId: string): AntigravityChat | undefined {
		return [...this._chats.values()].find(chat => chat.data?.sessionId === sessionId);
	}

	private _onSessionUpdate(sessionId: string, update: IAcpSessionUpdate): void {
		const replay = this._replays.get(sessionId);
		if (replay) {
			replay.push(update);
			return;
		}
		const chat = this._findChat(sessionId);
		const turn = chat?.runningTurn;
		if (!chat || !turn || turn.cancelled.isSettled) {
			return;
		}
		turn.updates.queue(() => this._handleUpdate(chat, turn, update)).catch(error => this._logService.error(error, '[Antigravity] Failed to handle session update'));
	}

	private async _handleUpdate(chat: AntigravityChat, turn: ITurn, update: IAcpSessionUpdate): Promise<void> {
		switch (update.sessionUpdate) {
			case 'agent_message_chunk':
			case 'agent_thought_chunk': {
				const content = update.content as unknown as { readonly type: string; readonly text?: string } | undefined;
				if (content?.type === 'text' && content.text) {
					this._appendText(chat, turn, update.sessionUpdate === 'agent_message_chunk' ? ResponsePartKind.Markdown : ResponsePartKind.Reasoning, content.text);
				}
				break;
			}
			case 'tool_call':
			case 'tool_call_update':
				if (update.toolCallId) {
					await this._handleToolCall(chat, turn, { ...update, toolCallId: update.toolCallId });
				}
				break;
			case 'session_info_update': {
				const title = (update as { readonly title?: unknown }).title;
				// Only the first title, so that one the user chose later is kept.
				if (typeof title === 'string' && title && !chat.title) {
					chat.title = title;
					this._onDidChatProgress.fire({ kind: 'action', resource: chat.context.owner.get(), action: { type: ActionType.SessionTitleChanged, title } });
				}
				break;
			}
		}
	}

	private _appendText(chat: AntigravityChat, turn: ITurn, kind: ResponsePartKind.Markdown | ResponsePartKind.Reasoning, text: string): void {
		const last = turn.parts.at(-1);
		if (last?.kind === kind) {
			last.content += text;
			this._fire(chat, turn, { type: kind === ResponsePartKind.Markdown ? ActionType.ChatDelta : ActionType.ChatReasoning, turnId: turn.id, partId: last.id, content: text });
		} else {
			const part = { kind, id: generateUuid(), content: text };
			turn.parts.push(part);
			// The state manager keeps the part it is given, and this one is appended to.
			this._fire(chat, turn, { type: ActionType.ChatResponsePart, turnId: turn.id, part: { ...part } });
		}
	}

	private async _handleToolCall(chat: AntigravityChat, turn: ITurn, update: IAcpToolCall): Promise<IToolCall> {
		const tools = this._clientTools.get(chat.resource.toString());
		const clientTool = getClientToolCall(update);
		if (clientTool) {
			update = { ...update, ...clientTool, title: tools?.merged().find(tool => tool.name === clientTool.name)?.title ?? clientTool.name };
		}
		let call = turn.toolCalls.get(update.toolCallId);
		if (!call) {
			call = this._startToolCall(chat, turn, update, clientTool && tools?.ownerOf(clientTool.name));
		} else {
			call.info = { ...call.info, ...update };
		}
		if (!call.done && (update.status === 'completed' || update.status === 'failed')) {
			call.done = true;
			await this._completeToolCall(chat, turn, call, update.status === 'completed');
		}
		return call;
	}

	private _startToolCall(chat: AntigravityChat, turn: ITurn, info: IAcpToolCall, clientId: string | undefined): IToolCall {
		const editPaths = isEdit(info) ? [...new Set(info.locations?.map(location => location.path))] : [];
		const input = info.rawInput ?? { toolCallId: info.toolCallId };
		const snapshot = Promise.all(editPaths.map(path => chat.editTracker.trackEditStart(path, undefined, input).catch(error => {
			this._logService.warn(`[Antigravity] Failed to read ${path} before it is edited`, error);
		})));
		const call: IToolCall = { info, editPaths, input, snapshot, clientId, claimed: false, done: false };
		turn.toolCalls.set(info.toolCallId, call);
		this._fire(chat, turn, { type: ActionType.ChatToolCallStart, turnId: turn.id, toolCallId: info.toolCallId, toolName: getToolName(info), displayName: getDisplayName(info), contributor: getContributor(call), _meta: getToolMeta(info) });
		// A client runs its tool once the call is ready, so that has to wait for permission.
		if (!clientId) {
			this._fire(chat, turn, { type: ActionType.ChatToolCallReady, turnId: turn.id, toolCallId: info.toolCallId, invocationMessage: getDisplayName(info), toolInput: getToolInput(info), confirmed: ToolCallConfirmationReason.NotNeeded, _meta: getToolMeta(info) });
		}
		return call;
	}

	private async _completeToolCall(chat: AntigravityChat, turn: ITurn, call: IToolCall, success: boolean): Promise<void> {
		const { info } = call;
		const content: ToolResultContent[] = [];
		await call.snapshot;
		for (const path of call.editPaths) {
			try {
				if (success) {
					await chat.editTracker.completeEdit(path, call.input);
				}
				const edit = await chat.editTracker.takeCompletedEdit(turn.id, info.toolCallId, path, getToolName(info), call.input, chat.model?.id, false, undefined, chat.resource.toString());
				if (edit) {
					content.push(edit);
				}
			} catch (error) {
				this._logService.warn(`[Antigravity] Failed to record the edit of ${path}`, error);
			}
		}
		const text = (info.content ?? []).map(item => item.type === 'content' ? item.content?.text ?? '' : '').join('\n').slice(0, MAX_TOOL_OUTPUT_LENGTH);
		if (text) {
			content.push({ type: ToolResultContentType.Text, text });
		}
		const result: ToolCallResult = {
			success,
			pastTenseMessage: getDisplayName(info),
			content,
			...(success ? {} : { error: { message: text || localize('antigravity.toolFailed', "The tool did not complete.") } }),
		};
		turn.parts.push({
			kind: ResponsePartKind.ToolCall,
			toolCall: { status: ToolCallStatus.Completed, toolCallId: info.toolCallId, toolName: getToolName(info), displayName: getDisplayName(info), invocationMessage: getDisplayName(info), toolInput: getToolInput(info), confirmed: ToolCallConfirmationReason.NotNeeded, contributor: getContributor(call), _meta: getToolMeta(info), ...result },
		});
		this._fire(chat, turn, { type: ActionType.ChatToolCallComplete, turnId: turn.id, toolCallId: info.toolCallId, result });
	}

	/** Finishes calls the turn left behind. Files they already wrote are still recorded, so those edits can be undone. */
	private async _releaseEdits(chat: AntigravityChat, turn: ITurn): Promise<void> {
		await turn.updates.queue(async () => {
			for (const call of turn.toolCalls.values()) {
				if (!call.done) {
					call.done = true;
					await this._completeToolCall(chat, turn, call, call.editPaths.length > 0 && call.info.status === 'in_progress');
				}
			}
		});
	}

	// #endregion

	// #region Permissions

	private async _onPermissionRequest(request: IAcpPermissionRequest): Promise<AcpPermissionOutcome> {
		const chat = this._findChat(request.sessionId);
		const turn = chat?.runningTurn;
		if (!chat || !turn || turn.cancelled.isSettled) {
			return { outcome: 'cancelled' };
		}
		const { toolCallId } = request.toolCall;
		const call = await turn.updates.queue(() => this._handleToolCall(chat, turn, request.toolCall));
		// Nothing is written before this is answered, so files are read in time.
		await call.snapshot;
		if (turn.cancelled.isSettled) {
			return { outcome: 'cancelled' };
		}

		const answer = new DeferredPromise<boolean | undefined>();
		this._permissions.set(toolCallId, { chat, answer });
		try {
			const { info } = call;
			const permissionKind = getPermissionKind(info);
			const path = info.locations?.[0]?.path;
			// Reading a shared skill is part of using it, as the other agents do without asking
			const allowOnce = request.options.find(option => option.kind === 'allow_once');
			if (permissionKind === AgentPermissionKind.Read && path && allowOnce && isEqualOrParent(normalize(path), getSharedSkillsDirectory(), !isLinux)) {
				return { outcome: 'selected', optionId: allowOnce.optionId };
			}
			const ask = () => {
				this._onDidChatProgress.fire({
					kind: 'pending_confirmation',
					chat: chat.resource,
					state: {
						status: ToolCallStatus.PendingConfirmation,
						toolCallId,
						toolName: getToolName(info),
						displayName: getDisplayName(info),
						invocationMessage: getDisplayName(info),
						toolInput: getToolInput(info),
						confirmationTitle: getConfirmationTitle(info),
						_meta: getToolMeta(info),
					},
					permissionKind,
					...(permissionKind === AgentPermissionKind.Write || permissionKind === AgentPermissionKind.Read ? { permissionPath: path } : {}),
					...(permissionKind === AgentPermissionKind.Shell ? { shellCommand: getToolInput(info), ...(isWindows ? {} : { shellLanguage: 'bash' as const }) } : {}),
					// The host checks one path, so it can't approve a call on others by itself, nor one that removes files.
					...(permissionKind === AgentPermissionKind.Write && (info.kind !== 'edit' || info.locations?.length !== 1) ? { requiresUserConfirmation: true as const } : {}),
				});
				return answer.p;
			};
			const approved = await (call.clientId ? chat.clientToolCalls.requestPermission(toolCallId, ask) : ask());
			const option = approved === undefined ? undefined : request.options.find(option => option.kind === (approved ? 'allow_once' : 'reject_once'));
			return option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' };
		} finally {
			this._permissions.delete(toolCallId);
		}
	}

	respondToPermissionRequest(requestId: string, approved: boolean): void {
		this._permissions.get(requestId)?.answer.complete(approved);
	}

	respondToUserInputRequest(): void { }

	// #endregion

	// #region Client tools

	/** Runs a tool of the client that Antigravity called over MCP, which doesn't tell the id of the call it reported before. */
	private async _callClientTool(sessionId: string, name: string, args: Record<string, unknown>): Promise<CallToolResult> {
		const chat = this._findChat(sessionId);
		const turn = chat?.runningTurn;
		let call: IToolCall | undefined;
		for (const end = Date.now() + CLIENT_TOOL_REPORT_TIMEOUT_MS; turn && !call && Date.now() < end; await timeout(50)) {
			await turn.updates.queue(async () => { });
			this._throwIfCancelled(turn);
			call = [...turn.toolCalls.values()].find(call => call.clientId && !call.claimed && !call.done && call.info.name === name && equals(call.info.rawInput, args));
			if (call) {
				call.claimed = true;
				break;
			}
		}
		if (!chat || !call) {
			throw new Error(`The tool ${name} can't be used now.`);
		}
		const { info } = call;
		return chat.clientToolCalls.awaitResult(info.toolCallId, () => this._onDidChatProgress.fire({
			kind: 'pending_confirmation',
			chat: chat.resource,
			state: {
				status: ToolCallStatus.PendingConfirmation,
				toolCallId: info.toolCallId,
				toolName: name,
				displayName: getDisplayName(info),
				invocationMessage: getDisplayName(info),
				toolInput: getToolInput(info),
			},
			permissionKind: AgentPermissionKind.CustomTool,
		}));
	}

	onClientToolCallComplete(chat: URI, toolCallId: string, result: ToolCallResult): void {
		const entry = this._chats.get(chat.toString());
		// Called for every tool, also for those that Antigravity ran.
		if (entry?.runningTurn?.toolCalls.get(toolCallId)?.clientId) {
			entry.clientToolCalls.complete(toolCallId, convertToolCallResult(result, toolCallId));
		}
	}

	getOrCreateActiveClient(chat: URI, _context: URI | IAgentChatContext, { clientId, displayName }: { readonly clientId: string; readonly displayName?: string }): IActiveClient {
		const key = chat.toString();
		let tools = this._clientTools.get(key);
		if (!tools) {
			tools = new ActiveClientToolSet();
			this._clientTools.set(key, tools);
		}
		const clientTools = tools;
		// Antigravity uses its own customizations.
		const customizations: readonly ClientPluginCustomization[] = [];
		return {
			clientId,
			displayName,
			customizations,
			get tools() { return clientTools.get(clientId); },
			set tools(value) { clientTools.set(clientId, value); },
		};
	}

	removeActiveClient(chat: URI, _context: URI | IAgentChatContext, clientId: string): void {
		this._clientTools.get(chat.toString())?.delete(clientId);
	}

	// #endregion

	// #region Configuration

	async resolveChatConfig(params: IAgentResolveChatConfigParams): Promise<ResolveSessionConfigResult> {
		return {
			schema: sessionConfigSchema.toProtocol(),
			values: sessionConfigSchema.validateOrDefault(params.config, { [SessionConfigKey.Mode]: 'interactive', [SessionConfigKey.AutoApprove]: 'default' }),
		};
	}

	getInheritedChatConfig(config: Readonly<Record<string, unknown>>): Record<string, unknown> | undefined {
		const keys = [SessionConfigKey.AutoApprove, SessionConfigKey.Permissions].filter(key => config[key] !== undefined);
		return keys.length ? Object.fromEntries(keys.map(key => [key, config[key]])) : undefined;
	}

	async chatConfigCompletions(): Promise<SessionConfigCompletionsResult> {
		return { items: [] };
	}

	async getChatCustomizations(): Promise<readonly Customization[]> {
		return [];
	}

	async setWorkingDirectory(): Promise<void> {
		throw new Error('Antigravity does not support changing the working directory of a chat.');
	}

	async listChatsToMigrate(): Promise<AgentChatMigrationResult> {
		return [];
	}

	// #region Conversations made outside this host

	/** Each call lists the conversations again, as the host asks again when it shows more of them. */
	startChatDiscovery(): Promise<void> {
		this._listedSessions = undefined;
		return this._discoverChats().catch(error => this._logService.warn('[Antigravity] Failed to list the conversations of the CLI', error));
	}

	/** Offers the CLI's conversations, made in Antigravity or its CLI, except the ones chats of this host continue. */
	private async _discoverChats(): Promise<void> {
		const [listed, owned] = await Promise.all([this._getListedSessions(), this._readOwnedSessions()]);
		const chats: IAgentDiscoveredChat[] = [];
		for (const session of listed.values()) {
			if (owned.has(session.sessionId)) {
				continue;
			}
			const uri = AgentSession.uri(this.id, session.sessionId);
			chats.push({ ...toChatMetadata(URI.parse(deriveLegacyDefaultChat(uri)), session), session: uri, external: true });
		}
		this._logService.info(`[Antigravity] Found ${chats.length} conversation(s) made outside DuckCode`);
		if (chats.length) {
			this._onDidDiscoverChats.fire(chats);
		}
	}

	private _getListedSessions(): Promise<ReadonlyMap<string, IListedSession>> {
		if (!this._listedSessions) {
			const listing = this._listedSessions = this._listSessions();
			listing.catch(() => {
				if (this._listedSessions === listing) {
					this._listedSessions = undefined;
				}
			});
		}
		return this._listedSessions;
	}

	async listNativeSessionIds(): Promise<ReadonlySet<string> | undefined> {
		return new Set((await this._listSessions()).keys());
	}

	private async _listSessions(): Promise<ReadonlyMap<string, IListedSession>> {
		const client = await this._getClient();
		const sessions = new Map<string, IListedSession>();
		let cursor: string | undefined;
		do {
			const page = await client.request<{ readonly sessions?: readonly IListedSession[]; readonly nextCursor?: string }>('session/list', cursor ? { cursor } : {});
			for (const session of page.sessions ?? []) {
				sessions.set(session.sessionId, session);
			}
			cursor = page.nextCursor;
		} while (cursor);
		return sessions;
	}

	/**
	 * The turns of a chat. A conversation made outside this host has none stored yet: it is replayed from the CLI
	 * the first time, stored, and continued from then on like a chat of this host.
	 */
	private async _getMessages(resource: URI, context: AgentChatOperationContext): Promise<readonly Turn[]> {
		const resolved = resolveAgentChatContext(context, resource);
		const turns = await this._readTurns(resolved.resource);
		if (turns.length || this._chats.get(resource.toString())?.data) {
			return turns;
		}
		const listed = (await this._getListedSessions().catch(() => undefined))?.get(AgentSession.id(resolved.owner.get()));
		if (!listed) {
			return turns;
		}
		const chat = this._getOrCreateChat(resource, context);
		return chat.sends.queue(async () => {
			const stored = await this._readTurns(resolved.resource);
			if (stored.length || chat.data) {
				return stored;
			}
			const replayed = await this._replay(listed);
			const database = this._sessionDataService.openDatabase(resolved.resource);
			try {
				await database.object.updateMetadata(TURNS_METADATA_KEY, () => JSON.stringify(replayed));
			} finally {
				database.dispose();
			}
			const time = toTime(listed);
			chat.title ??= listed.title;
			chat.data = { sessionId: listed.sessionId, startTime: time, modifiedTime: time, workingDirectories: listed.cwd ? [URI.file(listed.cwd).toString()] : [], title: chat.title, model: chat.model };
			this._saveData(chat);
			return replayed;
		});
	}

	/** Loads a conversation into the CLI, which sends its history as updates, and turns them into turns. */
	private async _replay(session: IListedSession): Promise<readonly Turn[]> {
		const client = await this._getClient();
		const updates: IAcpSessionUpdate[] = [];
		this._replays.set(session.sessionId, updates);
		try {
			await client.request('session/load', { sessionId: session.sessionId, cwd: session.cwd ?? homedir(), mcpServers: [] });
		} finally {
			this._replays.delete(session.sessionId);
		}
		return toTurns(updates, session.updatedAt ?? new Date().toISOString());
	}

	private _ownedSessionsFile(): string {
		return join(dirname(this._sessionDataService.getSessionDataDirById(this.id).fsPath), 'antigravity-sessions.json');
	}

	private async _readOwnedSessions(): Promise<Set<string>> {
		try {
			return new Set(JSON.parse(await promises.readFile(this._ownedSessionsFile(), 'utf8')) as string[]);
		} catch {
			return new Set();
		}
	}

	/** Remembers a conversation a chat of this host made, so that it is not offered again as one made elsewhere. */
	private async _recordOwnedSession(sessionId: string): Promise<void> {
		try {
			const owned = await this._readOwnedSessions();
			owned.add(sessionId);
			await promises.writeFile(this._ownedSessionsFile(), JSON.stringify([...owned]));
		} catch (error) {
			this._logService.warn('[Antigravity] Failed to record the session of a chat', error);
		}
	}

	// #endregion

	getProtectedResources(): ProtectedResourceMetadata[] {
		// The CLI signs in by itself.
		return [];
	}

	async authenticate(): Promise<boolean> {
		return false;
	}

	// #endregion

	async shutdown(): Promise<void> {
		this._disposeChats();
		this._client.clear();
	}

	private _disposeChats(): void {
		for (const chat of [...this._chats.values()]) {
			this._releaseChat(chat.resource);
		}
	}

	override dispose(): void {
		this._disposeChats();
		super.dispose();
	}
}

/** When a conversation was last updated. The CLI reports the zero time for some, which the catalog rejects, being before 1970. */
function toTime(session: IListedSession): number {
	const time = session.updatedAt ? Math.floor(Date.parse(session.updatedAt)) : NaN;
	return time > 0 ? time : Date.now();
}

function toChatMetadata(chat: URI, session: IListedSession): IAgentChatMetadata {
	const time = toTime(session);
	return { chat, startTime: time, modifiedTime: time, summary: session.title, workingDirectories: session.cwd ? [URI.file(session.cwd)] : undefined };
}

/** The turns of a replayed conversation: each prompt starts one, and what the agent sent until the next is its response. */
function toTurns(updates: readonly IAcpSessionUpdate[], time: string): Turn[] {
	const turns: Turn[] = [];
	// A tool call is first the id of the call, replaced by its last state when the turn is finished
	let turn: { readonly id: string; prompt: string; readonly parts: (ResponsePart | string)[]; readonly calls: Map<string, IAcpToolCall> } | undefined;
	let prompting = false;
	const finish = () => {
		if (turn) {
			const calls = turn.calls;
			turns.push({
				id: turn.id,
				startedAt: time,
				duration: 0,
				message: { text: turn.prompt, origin: { kind: MessageKind.User } },
				responseParts: turn.parts.map(part => typeof part === 'string' ? toToolCallPart(calls.get(part)!) : part),
				usage: undefined,
				state: TurnState.Complete,
			});
		}
	};
	for (const update of updates) {
		const content = (update as { readonly content?: unknown }).content as { readonly type?: string; readonly text?: string } | undefined;
		if (update.sessionUpdate === 'user_message_chunk') {
			if (!prompting) {
				finish();
				turn = { id: generateUuid(), prompt: '', parts: [], calls: new Map() };
				prompting = true;
			}
			// What follows the first text is context the editor sent along with the prompt.
			if (turn && !turn.prompt && content?.type === 'text' && content.text) {
				turn.prompt = content.text;
			}
			continue;
		}
		prompting = false;
		if (!turn) {
			continue;
		}
		switch (update.sessionUpdate) {
			case 'agent_message_chunk':
			case 'agent_thought_chunk': {
				if (content?.type === 'text' && content.text) {
					const kind = update.sessionUpdate === 'agent_message_chunk' ? ResponsePartKind.Markdown : ResponsePartKind.Reasoning;
					const last = turn.parts.at(-1);
					if (typeof last === 'object' && last.kind === kind) {
						last.content += content.text;
					} else {
						turn.parts.push({ kind, id: generateUuid(), content: content.text });
					}
				}
				break;
			}
			case 'tool_call':
			case 'tool_call_update': {
				if (!update.toolCallId) {
					break;
				}
				const known = turn.calls.get(update.toolCallId);
				const call: IAcpToolCall = { ...known, ...update, toolCallId: update.toolCallId };
				turn.calls.set(update.toolCallId, call);
				if (!known) {
					turn.parts.push(update.toolCallId);
				}
				break;
			}
		}
	}
	finish();
	return turns;
}

function toToolCallPart(info: IAcpToolCall): ResponsePart {
	const success = info.status !== 'failed';
	const text = (info.content ?? []).map(item => item.type === 'content' ? item.content?.text ?? '' : '').join('\n').slice(0, MAX_TOOL_OUTPUT_LENGTH);
	return {
		kind: ResponsePartKind.ToolCall,
		toolCall: {
			status: ToolCallStatus.Completed,
			toolCallId: info.toolCallId,
			toolName: getToolName(info),
			displayName: getDisplayName(info),
			invocationMessage: getDisplayName(info),
			toolInput: getToolInput(info),
			confirmed: ToolCallConfirmationReason.NotNeeded,
			_meta: getToolMeta(info),
			success,
			pastTenseMessage: getDisplayName(info),
			content: text ? [{ type: ToolResultContentType.Text, text }] : [],
			...(success ? {} : { error: { message: text || localize('antigravity.toolFailed', "The tool did not complete.") } }),
		},
	};
}

/** The call of a client's tool in a call of Antigravity's tool that calls tools over MCP. */
function getClientToolCall({ name, rawInput }: IAcpToolCall): Pick<IAcpToolCall, 'kind' | 'rawInput'> & { readonly name: string } | undefined {
	if (name !== 'call_mcp_tool' || !isClientToolServerName(rawInput?.ServerName) || typeof rawInput?.ToolName !== 'string') {
		return undefined;
	}
	return { name: rawInput.ToolName, kind: 'other', rawInput: (rawInput.Arguments ?? {}) as Record<string, unknown> };
}

function getContributor({ clientId }: IToolCall): ToolCallContributor | undefined {
	return clientId ? { kind: ToolCallContributorKind.Client, clientId } : undefined;
}

function isEdit(info: IAcpToolCall): boolean {
	return info.kind === 'edit' || info.kind === 'delete' || info.kind === 'move';
}

function getToolName(info: IAcpToolCall): string {
	return info.name ?? info.kind ?? 'tool';
}

function getDisplayName(info: IAcpToolCall): string {
	const path = info.locations?.[0]?.path;
	if (info.kind === 'edit' && path) {
		return localize('antigravity.edit', "Edit {0}", basename(path));
	}
	return info.title || getToolName(info);
}

function getConfirmationTitle(info: IAcpToolCall): string {
	return info.kind === 'execute'
		? localize('antigravity.confirmCommand', "Run command?")
		: localize('antigravity.confirmTool', "Allow {0}?", getDisplayName(info));
}

function getToolInput(info: IAcpToolCall): string | undefined {
	const command = info.rawInput?.CommandLine;
	if (info.kind === 'execute' && typeof command === 'string') {
		return command;
	}
	return info.rawInput && JSON.stringify(info.rawInput, undefined, 2);
}

function getToolMeta(info: IAcpToolCall): Record<string, unknown> | undefined {
	return info.kind === 'execute' ? toToolCallMeta({ toolKind: 'terminal', language: 'shellscript' }) : undefined;
}

/** The skills that all agents read, see `claudeSdkOptions.ts`. */
function getSharedSkillsDirectory(): string {
	return join(homedir(), '.agents', 'skills');
}

function getPermissionKind(info: IAcpToolCall): AgentPermissionKind {
	if (isEdit(info)) {
		return AgentPermissionKind.Write;
	}
	switch (info.kind) {
		// Without a command to check, the host must not treat the call as a shell command.
		case 'execute': return typeof info.rawInput?.CommandLine === 'string' ? AgentPermissionKind.Shell : AgentPermissionKind.CustomTool;
		case 'read': return info.locations?.length === 1 ? AgentPermissionKind.Read : AgentPermissionKind.CustomTool;
		default: return AgentPermissionKind.CustomTool;
	}
}

/** Tells a new session what was said in the turns of an earlier one, leaving out the oldest ones when they are long. */
function toTranscript(turns: readonly Turn[]): string {
	const entries: string[] = [];
	let length = 0;
	for (const turn of [...turns].reverse()) {
		const answer = turn.responseParts.map(part => part.kind === ResponsePartKind.Markdown ? part.content : '').join('');
		const entry = `User: ${turn.message.text}\n\nYou: ${answer}`;
		length += entry.length;
		if (length > MAX_TRANSCRIPT_LENGTH) {
			break;
		}
		entries.unshift(entry);
	}
	return `This continues an earlier conversation. What was said so far:\n\n<conversation>\n${entries.join('\n\n')}\n</conversation>\n\nThe user's new message follows.`;
}

function toAcpPrompt(prompt: string, attachments: readonly MessageAttachment[] | undefined): object[] {
	const blocks: object[] = [{ type: 'text', text: prompt }];
	for (const attachment of attachments ?? []) {
		switch (attachment.type) {
			case MessageAttachmentKind.Resource: {
				const range = attachment.selection?.range;
				blocks.push({ type: 'resource_link', uri: attachment.uri, name: attachment.label });
				if (range) {
					blocks.push({ type: 'text', text: `The user selected lines ${range.start.line + 1}-${range.end.line + 1} of ${attachment.label}.` });
				}
				break;
			}
			case MessageAttachmentKind.EmbeddedResource:
				blocks.push(attachment.contentType.startsWith('image/')
					? { type: 'image', data: attachment.data, mimeType: attachment.contentType }
					: { type: 'text', text: `${attachment.label}:\n${Buffer.from(attachment.data, 'base64').toString('utf8')}` });
				break;
			case MessageAttachmentKind.Simple:
				if (attachment.modelRepresentation) {
					blocks.push({ type: 'text', text: attachment.modelRepresentation });
				}
				break;
		}
	}
	return blocks;
}
