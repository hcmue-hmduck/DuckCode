/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { RootState } from './state/protocol/state.js';

/** The root config key through which clients ask an agent to change its account. */
export const AGENT_ACCOUNT_REQUEST_KEY = 'vscode.agentAccounts.request';

/** The id of the account that the agent's own CLI uses, which is signed in to outside of the agent host. */
/**
 * The workbench command that switches the account of the agent its first argument names, a provider id, or of the
 * chat view's selected tab. A second argument of `true` signs in to another account right away.
 */
export const SWITCH_AGENT_ACCOUNT_COMMAND_ID = 'workbench.action.chat.switchAgentAccount';

export const DEFAULT_AGENT_ACCOUNT_ID = 'default';

export interface IAgentAccount {
	readonly id: string;
	/** Usually the account's email. Unknown until the account was used. */
	readonly label?: string;
	readonly plan?: string;
	/** The limits on the account's use, as the agent last reported them. */
	readonly limits?: readonly IAgentUsageLimit[];
}

/** How much of a limit on an account's use is used. */
export interface IAgentUsageLimit {
	/** What the limit is, such as its window. */
	readonly label: string;
	/** The models the limit applies to, when it doesn't apply to all. */
	readonly group?: string;
	/** From 0 to 100. */
	readonly usedPercent: number;
	/** When the limit resets, in milliseconds since the epoch. */
	readonly resetsAt?: number;
}

export interface IAgentAccountsInfo {
	/** Whether several accounts stay signed in. Otherwise signing in to another account replaces the current one. */
	readonly multiple: boolean;
	readonly accounts: readonly IAgentAccount[];
	readonly active: string;
	readonly signingIn?: boolean;
	/** Why the request with this id failed. */
	readonly error?: { readonly request: string; readonly message: string };
	/** The last request that was handled, whether or not it failed. */
	readonly handled?: string;
}

export type AgentAccountAction = 'signIn' | 'cancelSignIn' | 'use' | 'remove';

export interface IAgentAccountRequest {
	readonly agent: string;
	readonly request: string;
	readonly action: AgentAccountAction;
	/** The account to use or remove. */
	readonly account?: string;
}

/** The root config key under which an agent publishes its accounts. */
export function agentAccountsKey(agent: string): string {
	return `vscode.agentAccounts.${agent}`;
}

export function isAgentAccountRequestFor(value: unknown, agent: string): value is IAgentAccountRequest {
	if (!value || typeof value !== 'object') {
		return false;
	}
	const request: Partial<IAgentAccountRequest> = value;
	return request.agent === agent && typeof request.request === 'string' && typeof request.action === 'string';
}

/** The accounts an agent published, or `undefined` if it doesn't support changing them. */
export function readAgentAccounts(state: RootState | undefined, agent: string): IAgentAccountsInfo | undefined {
	const value = state?.config?.values[agentAccountsKey(agent)];
	if (!value || typeof value !== 'object') {
		return undefined;
	}
	const info = value as Partial<IAgentAccountsInfo>;
	return Array.isArray(info.accounts) && typeof info.active === 'string' ? info as IAgentAccountsInfo : undefined;
}

/** The account the agent uses. */
export function getActiveAgentAccount(info: IAgentAccountsInfo | undefined): IAgentAccount | undefined {
	return info?.accounts.find(account => account.id === info.active);
}
