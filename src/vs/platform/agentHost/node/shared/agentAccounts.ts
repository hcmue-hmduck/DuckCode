/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { spawn, type ChildProcess } from 'child_process';
import { promises, readFileSync } from 'fs';
import { homedir } from 'os';
import { Sequencer } from '../../../../base/common/async.js';
import { CancellationError, isCancellationError } from '../../../../base/common/errors.js';
import { Disposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { equals } from '../../../../base/common/objects.js';
import { join } from '../../../../base/common/path.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { localize } from '../../../../nls.js';
import { ILogService } from '../../../log/common/log.js';
import { AGENT_ACCOUNT_REQUEST_KEY, agentAccountsKey, DEFAULT_AGENT_ACCOUNT_ID, isAgentAccountRequestFor, type IAgentAccount, type IAgentAccountRequest, type IAgentAccountsInfo, type IAgentUsageLimit } from '../../common/agentAccounts.js';
import { IAgentConfigurationService } from '../agentConfigurationService.js';

/** How long the user has to sign in, in their browser. */
const SIGN_IN_TIMEOUT_MS = 10 * 60 * 1000;

/** The environment for an agent's CLI, without what only concerns this process. */
export function getAgentCliEnvironment(): NodeJS.ProcessEnv {
	return Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== 'NODE_OPTIONS' && !key.startsWith('VSCODE_') && !key.startsWith('ELECTRON_')));
}

/** Answers clients' requests to change an agent's account, one at a time. */
export abstract class AgentAccountChannel extends Disposable {

	private readonly _operations = new Sequencer();
	private _lastRequest: string | undefined;
	private _signingIn = false;
	private _error: IAgentAccountsInfo['error'];

	constructor(
		protected readonly _agent: string,
		protected readonly _configurationService: IAgentConfigurationService,
		protected readonly _logService: ILogService,
	) {
		super();
		this._register(this._configurationService.onDidRootConfigChange(() => this._handleRequest()));
	}

	protected abstract _getAccounts(): Pick<IAgentAccountsInfo, 'multiple' | 'accounts' | 'active'>;
	protected abstract _signIn(): Promise<void>;
	protected abstract _cancelSignIn(): void;
	protected abstract _use(account: string): Promise<void>;
	protected abstract _remove(account: string): Promise<void>;

	protected _publish(handled?: string): void {
		this._configurationService.publishRootTransientValues?.({
			[agentAccountsKey(this._agent)]: { ...this._getAccounts(), signingIn: this._signingIn, error: this._error, handled } satisfies IAgentAccountsInfo,
		});
	}

	private _handleRequest(): void {
		const request = this._configurationService.getRootConfigValues?.()[AGENT_ACCOUNT_REQUEST_KEY];
		if (!isAgentAccountRequestFor(request, this._agent) || request.request === this._lastRequest) {
			return;
		}
		this._lastRequest = request.request;
		this._configurationService.updateRootConfig({ [AGENT_ACCOUNT_REQUEST_KEY]: undefined });
		if (request.action === 'cancelSignIn') {
			this._cancelSignIn();
		} else if (!this._signingIn) {
			if (request.action === 'signIn') {
				this._signingIn = true;
				this._publish();
			}
			void this._operations.queue(() => this._run(request));
		}
	}

	private async _run(request: IAgentAccountRequest): Promise<void> {
		this._error = undefined;
		try {
			if (request.action === 'signIn') {
				await this._signIn();
			} else if (request.account !== undefined) {
				await (request.action === 'remove' ? this._remove(request.account) : this._use(request.account));
			}
		} catch (error) {
			if (isCancellationError(error)) {
				return;
			}
			this._logService.warn(`[AgentAccounts] ${this._agent}: ${request.action} failed`, error);
			this._error = { request: request.request, message: error instanceof Error ? error.message : String(error) };
		} finally {
			this._signingIn = false;
			this._publish(request.request);
		}
	}
}

/** An agent whose CLI keeps all that belongs to an account in a directory that an environment variable names. */
export interface IAgentAccountDirectoryOptions {
	readonly agent: string;
	readonly environmentVariable: string;
	/** The CLI's own directory. */
	readonly defaultDirectory: string;
	/** What in that directory all accounts share, such as settings and the chats, which every account can continue. */
	readonly shared: readonly string[];
	readonly signInArguments: readonly string[];
	readonly signOutArguments: readonly string[];
	findExecutable(): Promise<string | undefined>;
	/** Throws if the account can't change now. */
	checkCanChange(): void;
	/** Makes the agent use the account of the new {@link AgentAccounts.directory}. */
	didChange(): Promise<void>;
}

/**
 * The accounts of an agent, which stay signed in next to each other: each but the default has a directory of its own, in
 * which the agent's CLI itself signs in and keeps the credentials. The agent host never reads these.
 */
export class AgentAccounts extends AgentAccountChannel {

	private readonly _root: string;
	private readonly _file: string;
	private readonly _accounts: IAgentAccount[];
	private _active: string;
	private _signInProcess: ChildProcess | undefined;

	constructor(
		private readonly _options: IAgentAccountDirectoryOptions,
		configurationService: IAgentConfigurationService,
		logService: ILogService,
		root = join(homedir(), '.vscode-agent-accounts'),
	) {
		super(_options.agent, configurationService, logService);
		this._root = join(root, _options.agent);
		this._file = join(this._root, 'accounts.json');
		const stored = this._read();
		this._accounts = [stored.accounts.find(account => account.id === DEFAULT_AGENT_ACCOUNT_ID) ?? { id: DEFAULT_AGENT_ACCOUNT_ID }, ...stored.accounts.filter(account => account.id !== DEFAULT_AGENT_ACCOUNT_ID)];
		this._active = this._accounts.some(account => account.id === stored.active) ? stored.active : DEFAULT_AGENT_ACCOUNT_ID;
		this._register(toDisposable(() => this._cancelSignIn()));
		this._publish();
	}

	/** The directory of the account in use, or `undefined` for the default. */
	get directory(): string | undefined {
		return this._active === DEFAULT_AGENT_ACCOUNT_ID ? undefined : this._directoryOf(this._active);
	}

	/** Records what the agent reports about the account that has this directory. */
	describe(directory: string | undefined, label: string | undefined, plan: string | undefined): void {
		const index = this._indexOf(directory);
		const account = this._accounts[index];
		if (account && label && (account.label !== label || account.plan !== plan)) {
			this._accounts[index] = { ...account, label, plan };
			this._write().catch(error => this._logService.warn('[AgentAccounts] Failed to save', error));
			this._publish();
		}
	}

	/** Records the limits on the use of the account that has this directory, which aren't saved. */
	describeLimits(directory: string | undefined, limits: readonly IAgentUsageLimit[]): void {
		const index = this._indexOf(directory);
		const account = this._accounts[index];
		if (account && !equals(account.limits, limits)) {
			this._accounts[index] = { ...account, limits };
			this._publish();
		}
	}

	private _indexOf(directory: string | undefined): number {
		return this._accounts.findIndex(account => (account.id === DEFAULT_AGENT_ACCOUNT_ID ? undefined : this._directoryOf(account.id)) === directory);
	}

	protected _getAccounts(): Pick<IAgentAccountsInfo, 'multiple' | 'accounts' | 'active'> {
		return { multiple: true, accounts: [...this._accounts], active: this._active };
	}

	protected async _signIn(): Promise<void> {
		this._options.checkCanChange();
		const id = generateUuid();
		const directory = this._directoryOf(id);
		await promises.mkdir(directory, { recursive: true, mode: 0o700 });
		try {
			await this._shareWith(directory);
			await this._runCli(directory, this._options.signInArguments, child => this._signInProcess = child);
			this._options.checkCanChange();
		} catch (error) {
			await promises.rm(directory, { recursive: true, force: true });
			throw error;
		} finally {
			this._signInProcess = undefined;
		}
		this._accounts.push({ id });
		await this._use(id);
	}

	protected _cancelSignIn(): void {
		this._signInProcess?.kill();
	}

	protected async _use(id: string): Promise<void> {
		if (id === this._active) {
			return;
		}
		if (!this._accounts.some(account => account.id === id)) {
			throw new Error(localize('agentAccounts.unknown', "This account is no longer available."));
		}
		this._options.checkCanChange();
		this._active = id;
		const directory = this.directory;
		if (directory) {
			await this._shareWith(directory);
		}
		await this._write();
		await this._options.didChange();
	}

	protected async _remove(id: string): Promise<void> {
		const index = this._accounts.findIndex(account => account.id === id);
		if (index === -1 || id === DEFAULT_AGENT_ACCOUNT_ID) {
			return;
		}
		if (id === this._active) {
			await this._use(DEFAULT_AGENT_ACCOUNT_ID);
		}
		const directory = this._directoryOf(id);
		await this._runCli(directory, this._options.signOutArguments).catch(error => this._logService.warn('[AgentAccounts] Failed to sign out', error));
		this._accounts.splice(index, 1);
		await this._write();
		// Only removes the links to what is shared.
		await promises.rm(directory, { recursive: true, force: true });
	}

	private _directoryOf(id: string): string {
		return join(this._root, id);
	}

	private async _shareWith(directory: string): Promise<void> {
		for (const name of this._options.shared) {
			const target = join(this._options.defaultDirectory, name);
			if (await promises.access(target).then(() => true, () => false)) {
				await promises.symlink(target, join(directory, name)).catch((error: NodeJS.ErrnoException) => {
					if (error.code !== 'EEXIST') {
						throw error;
					}
				});
			}
		}
	}

	private async _runCli(directory: string, args: readonly string[], onStart?: (child: ChildProcess) => void): Promise<void> {
		const executable = await this._options.findExecutable();
		if (!executable) {
			throw new Error(localize('agentAccounts.noExecutable', "Install the agent's extension to change accounts."));
		}
		await new Promise<void>((resolve, reject) => {
			const child = spawn(executable, args, {
				env: { ...getAgentCliEnvironment(), [this._options.environmentVariable]: directory },
				// Kept open, as the CLI may also read a code from it while it waits for the browser
				stdio: ['pipe', 'ignore', 'ignore'],
				timeout: SIGN_IN_TIMEOUT_MS,
			});
			onStart?.(child);
			child.on('error', reject);
			child.on('exit', code => code === 0 ? resolve() : reject(child.killed ? new CancellationError() : new Error(localize('agentAccounts.failed', "Sign-in failed."))));
		});
	}

	private _read(): { readonly active: string; readonly accounts: readonly IAgentAccount[] } {
		try {
			// A tiny file, read once, before the agent may start: it must not run with another account meanwhile.
			// eslint-disable-next-line local/code-no-sync-fs
			const { active, accounts } = JSON.parse(readFileSync(this._file, 'utf8'));
			if (typeof active === 'string' && Array.isArray(accounts)) {
				// An id names a directory
				return { active, accounts: accounts.filter(account => typeof account?.id === 'string' && /^[\w-]+$/.test(account.id)) };
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
				this._logService.warn('[AgentAccounts] Ignoring invalid accounts', error);
			}
		}
		return { active: DEFAULT_AGENT_ACCOUNT_ID, accounts: [] };
	}

	private async _write(): Promise<void> {
		await promises.mkdir(this._root, { recursive: true, mode: 0o700 });
		await promises.writeFile(this._file, JSON.stringify({ active: this._active, accounts: this._accounts.map(account => ({ id: account.id, label: account.label, plan: account.plan })) }, undefined, '\t'), { mode: 0o600 });
	}
}
