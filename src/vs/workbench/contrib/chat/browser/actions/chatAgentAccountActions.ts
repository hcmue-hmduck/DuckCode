/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Codicon } from '../../../../../base/common/codicons.js';
import { Event } from '../../../../../base/common/event.js';
import { DisposableStore } from '../../../../../base/common/lifecycle.js';
import Severity from '../../../../../base/common/severity.js';
import { ThemeIcon } from '../../../../../base/common/themables.js';
import { generateUuid } from '../../../../../base/common/uuid.js';
import { ServicesAccessor } from '../../../../../editor/browser/editorExtensions.js';
import { localize, localize2 } from '../../../../../nls.js';
import { Action2, MenuId, registerAction2 } from '../../../../../platform/actions/common/actions.js';
import { AGENT_ACCOUNT_REQUEST_KEY, DEFAULT_AGENT_ACCOUNT_ID, readAgentAccounts, SWITCH_AGENT_ACCOUNT_COMMAND_ID, type AgentAccountAction, type IAgentAccount, type IAgentAccountsInfo } from '../../../../../platform/agentHost/common/agentAccounts.js';
import { ANTIGRAVITY_AGENT_PROVIDER_ID, CLAUDE_AGENT_PROVIDER_ID, CODEX_AGENT_PROVIDER_ID } from '../../../../../platform/agentHost/common/agent.js';
import { IAgentHostService } from '../../../../../platform/agentHost/common/agentService.js';
import { ActionType } from '../../../../../platform/agentHost/common/state/sessionActions.js';
import { ROOT_STATE_URI } from '../../../../../platform/agentHost/common/state/sessionState.js';
import { ContextKeyExpr } from '../../../../../platform/contextkey/common/contextkey.js';
import { IDialogService } from '../../../../../platform/dialogs/common/dialogs.js';
import { INotificationService } from '../../../../../platform/notification/common/notification.js';
import { IProgressService, ProgressLocation } from '../../../../../platform/progress/common/progress.js';
import { IQuickInputButton, IQuickInputService, IQuickPickItem, IQuickPickSeparator } from '../../../../../platform/quickinput/common/quickInput.js';
import { ChatContextKeys } from '../../common/actions/chatContextKeys.js';
import { SessionType } from '../../common/chatSessionsService.js';
import { getChatSessionType } from '../../common/model/chatUri.js';
import { getAgentSessionProviderName } from '../agentSessions/agentSessions.js';
import { ChatViewId, IChatWidgetService, isIChatViewViewContext } from '../chat.js';
import { CHAT_CATEGORY } from './chatActions.js';

/** The agents that can change their account, by session type. */
const AGENTS: ReadonlyMap<string, string> = new Map<string, string>([
	[SessionType.AgentHostClaude, CLAUDE_AGENT_PROVIDER_ID],
	[SessionType.AgentHostCodex, CODEX_AGENT_PROVIDER_ID],
	[SessionType.AgentHostAntigravity, ANTIGRAVITY_AGENT_PROVIDER_ID],
]);

interface IAccountItem extends IQuickPickItem {
	/** The account to use, or `undefined` to sign in to another. */
	readonly account?: IAgentAccount;
}

const removeButton: IQuickInputButton = {
	iconClass: ThemeIcon.asClassName(Codicon.trash),
	tooltip: localize('agentAccount.remove', "Sign Out and Remove"),
};

class SwitchAgentAccountAction extends Action2 {

	static readonly ID = SWITCH_AGENT_ACCOUNT_COMMAND_ID;

	constructor() {
		super({
			id: SwitchAgentAccountAction.ID,
			title: localize2('agentAccount.switch', "Switch Agent Account..."),
			category: CHAT_CATEGORY,
			icon: Codicon.account,
			f1: true,
			precondition: ChatContextKeys.enabled,
			menu: {
				id: MenuId.ViewTitle,
				when: ContextKeyExpr.equals('view', ChatViewId),
				group: 'navigation',
				order: 0,
			},
		});
	}

	/**
	 * @param provider The agent whose account to switch. By default, that of the chat view's selected tab.
	 * @param signIn Whether to sign in to another account right away, rather than to pick one.
	 */
	override async run(accessor: ServicesAccessor, provider?: string, signIn?: boolean): Promise<void> {
		const agentHostService = accessor.get(IAgentHostService);
		const dialogService = accessor.get(IDialogService);
		const notificationService = accessor.get(INotificationService);
		const progressService = accessor.get(IProgressService);
		const quickInputService = accessor.get(IQuickInputService);
		const widgets = accessor.get(IChatWidgetService).getAllWidgets();

		let sessionType: string | undefined;
		if (typeof provider === 'string') {
			sessionType = [...AGENTS].find(([, agent]) => agent === provider)?.[0];
		} else {
			// The agent of the chat view's selected tab
			const widget = widgets.find(widget => isIChatViewViewContext(widget.viewContext) && widget.viewContext.viewId === ChatViewId);
			sessionType = widget?.viewModel && getChatSessionType(widget.viewModel.sessionResource);
		}
		const agent = sessionType && AGENTS.get(sessionType);
		const getInfo = () => {
			const state = agentHostService.rootState.value;
			return agent && !(state instanceof Error) ? readAgentAccounts(state, agent) : undefined;
		};
		const info = getInfo();
		if (!agent || !sessionType || !info) {
			notificationService.info(localize('agentAccount.none', "Select the tab of the agent whose account you want to switch, and try again."));
			return;
		}
		const name = getAgentSessionProviderName(sessionType);

		const dispatch = (action: AgentAccountAction, account?: string): string => {
			const request = generateUuid();
			agentHostService.dispatch(ROOT_STATE_URI, { type: ActionType.RootConfigChanged, config: { [AGENT_ACCOUNT_REQUEST_KEY]: { agent, request, action, account } } });
			return request;
		};
		/** Resolves once the agent has handled the request. */
		const handle = async (action: AgentAccountAction, account?: string): Promise<void> => {
			const store = new DisposableStore();
			try {
				const done = new Promise<IAgentAccountsInfo | undefined>(resolve => {
					store.add(agentHostService.rootState.onDidChange(() => {
						const info = getInfo();
						if (info?.handled === request) {
							resolve(info);
						}
					}));
					store.add(Event.once(agentHostService.onAgentHostExit)(() => resolve(undefined)));
				});
				const request = dispatch(action, account);
				const result = await done;
				if (result?.error?.request === request) {
					notificationService.error(result.error.message);
				}
			} finally {
				store.dispose();
			}
		};
		const switching = (action: AgentAccountAction, account: string) => progressService.withProgress({ location: ProgressLocation.Notification, delay: 500, title: localize('agentAccount.switching', "Switching the {0} account...", name) }, () => handle(action, account));

		if (info.signingIn) {
			const { confirmed } = await dialogService.confirm({ message: localize('agentAccount.cancelSignIn', "{0} is waiting for you to sign in, in your browser. Stop waiting?", name), primaryButton: localize('agentAccount.stop', "Stop") });
			if (confirmed) {
				dispatch('cancelSignIn');
			}
			return;
		}

		if (signIn !== true) {
			const items: (IAccountItem | IQuickPickSeparator)[] = [];
			for (const account of info.accounts) {
				items.push({
					account,
					label: account.label ?? (account.id === DEFAULT_AGENT_ACCOUNT_ID ? localize('agentAccount.default', "Default Account") : localize('agentAccount.unknown', "Account")),
					description: [account.plan, account.id === info.active ? localize('agentAccount.current', "in use") : undefined].filter(Boolean).join(' \u00b7 '),
					iconClass: ThemeIcon.asClassName(account.id === info.active ? Codicon.check : Codicon.account),
					buttons: account.id === DEFAULT_AGENT_ACCOUNT_ID ? undefined : [removeButton],
				});
			}
			items.push({ type: 'separator' });
			items.push({
				label: info.multiple ? localize('agentAccount.add', "Add Account...") : localize('agentAccount.replace', "Sign In to Another Account..."),
				iconClass: ThemeIcon.asClassName(Codicon.add),
			});

			let removed: IAgentAccount | undefined;
			const picked = await quickInputService.pick<IAccountItem>(items, {
				title: localize('agentAccount.title', "{0} Account", name),
				placeHolder: info.multiple ? localize('agentAccount.placeholder', "Select the account that {0} uses", name) : undefined,
				onDidTriggerItemButton: ({ item }) => {
					removed = item.account;
					quickInputService.cancel();
				},
			});

			if (removed) {
				const { confirmed } = await dialogService.confirm({
					type: Severity.Warning,
					message: localize('agentAccount.confirmRemove', "Sign out of {0} and remove it?", removed.label ?? localize('agentAccount.thisAccount', "this account")),
					detail: localize('agentAccount.confirmRemoveDetail', "Your chats are kept."),
					primaryButton: localize('agentAccount.removeButton', "Remove"),
				});
				if (confirmed) {
					await switching('remove', removed.id);
				}
				return;
			}
			if (!picked) {
				return;
			}
			if (picked.account) {
				if (picked.account.id !== info.active) {
					await switching('use', picked.account.id);
				}
				return;
			}
		}
		if (!info.multiple) {
			const { confirmed } = await dialogService.confirm({
				message: localize('agentAccount.confirmReplace', "Sign out of {0} and sign in to another account?", name),
				detail: localize('agentAccount.confirmReplaceDetail', "{0} keeps one account at a time. This also signs out its command-line tool.", name),
				primaryButton: localize('agentAccount.continue', "Continue"),
			});
			if (!confirmed) {
				return;
			}
		}
		await progressService.withProgress({
			location: ProgressLocation.Notification,
			title: localize('agentAccount.signingIn', "Sign in to {0} in your browser.", name),
			cancellable: true,
		}, () => handle('signIn'), () => { dispatch('cancelSignIn'); });
	}
}

export function registerChatAgentAccountActions(): void {
	registerAction2(SwitchAgentAccountAction);
}
