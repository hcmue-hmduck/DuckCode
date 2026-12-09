/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/chatAgentTabs.css';
import { $, addDisposableListener, append, EventHelper, EventType } from '../../../../../../base/browser/dom.js';
import { StandardKeyboardEvent } from '../../../../../../base/browser/keyboardEvent.js';
import { BaseActionViewItem, IBaseActionViewItemOptions } from '../../../../../../base/browser/ui/actionbar/actionViewItems.js';
import { renderIcon } from '../../../../../../base/browser/ui/iconLabel/iconLabels.js';
import { IAction } from '../../../../../../base/common/actions.js';
import { Codicon } from '../../../../../../base/common/codicons.js';
import { Event } from '../../../../../../base/common/event.js';
import { KeyCode } from '../../../../../../base/common/keyCodes.js';
import { autorun, IObservable } from '../../../../../../base/common/observable.js';
import { localize, localize2 } from '../../../../../../nls.js';
import { MenuId, registerAction2 } from '../../../../../../platform/actions/common/actions.js';
import { ContextKeyExpr } from '../../../../../../platform/contextkey/common/contextkey.js';
import { IHoverService } from '../../../../../../platform/hover/browser/hover.js';
import { ServicesAccessor } from '../../../../../../platform/instantiation/common/instantiation.js';
import { ViewAction } from '../../../../../browser/parts/views/viewPane.js';
import { IView } from '../../../../../common/views.js';
import { IChatService } from '../../../common/chatService/chatService.js';
import { IChatSessionsService, SessionType } from '../../../common/chatSessionsService.js';
import { getChatSessionType } from '../../../common/model/chatUri.js';
import { getAgentSessionProviderIcon, getAgentSessionProviderName } from '../../agentSessions/agentSessions.js';
import { ChatViewId } from '../../chat.js';

/** The agents with a tab, in the order of their tabs. */
export const CHAT_TAB_AGENTS: readonly string[] = [SessionType.AgentHostAntigravity, SessionType.AgentHostCodex, SessionType.AgentHostClaude];

/** A view with a tab for each agent. */
export interface IChatAgentTabsView extends IView {
	showNextAgent(): void;
}

export const CHAT_AGENT_TABS_ACTION_ID = 'workbench.action.chat.showNextAgent';

// Shown as the tabs, or as this action where there is no room for them.
registerAction2(class extends ViewAction<IChatAgentTabsView> {
	constructor() {
		super({
			id: CHAT_AGENT_TABS_ACTION_ID,
			viewId: ChatViewId,
			title: localize2('chatShowNextAgent', "Chat with Next Agent"),
			icon: Codicon.agent,
			f1: false,
			menu: {
				id: MenuId.ViewTitle,
				when: ContextKeyExpr.equals('view', ChatViewId),
				group: 'navigation',
				order: -10,
			},
		});
	}

	runInView(_accessor: ServicesAccessor, view: IChatAgentTabsView): void {
		view.showNextAgent();
	}
});

/** An icon for each agent, in the title of the chat view. */
export class ChatAgentTabsActionViewItem extends BaseActionViewItem {

	private readonly _tabs = new Map<string, HTMLButtonElement>();

	constructor(
		action: IAction,
		options: IBaseActionViewItemOptions | undefined,
		private readonly _active: IObservable<string | undefined>,
		private readonly _select: (agent: string) => void,
		@IChatSessionsService private readonly _chatSessionsService: IChatSessionsService,
		@IChatService private readonly _chatService: IChatService,
		@IHoverService private readonly _hoverService: IHoverService,
	) {
		super(undefined, action, options);
	}

	// The tabs are what can be clicked, rather than the item.
	override render(container: HTMLElement): void {
		this.element = container;
		const tabs = append(container, $('.chat-agent-tabs', { role: 'tablist', 'aria-label': localize('chatAgentTabs', "Agents") }));
		for (const agent of CHAT_TAB_AGENTS) {
			const tab = append(tabs, $<HTMLButtonElement>('button.chat-agent-tab', { role: 'tab', type: 'button' }));
			tab.dataset.chatSessionType = agent;
			append(tab, renderIcon(getAgentSessionProviderIcon(agent)));
			this._register(this._hoverService.setupDelayedHover(tab, { content: getAgentSessionProviderName(agent) }));
			this._register(addDisposableListener(tab, EventType.CLICK, e => {
				EventHelper.stop(e, true);
				this._select(agent);
			}));
			this._tabs.set(agent, tab);
		}
		this._register(addDisposableListener(tabs, EventType.KEY_DOWN, e => this._onKeyDown(e)));

		this._register(Event.any<unknown>(this._chatSessionsService.onDidChangeAvailability, this._chatSessionsService.onDidChangeItemsProviders)(() => this._updateAvailability()));
		this._updateAvailability();

		this._register(autorun(reader => {
			const active = this._active.read(reader);
			const focusable = active && this._tabs.has(active) ? active : CHAT_TAB_AGENTS[0];
			for (const [agent, tab] of this._tabs) {
				tab.classList.toggle('active', agent === active);
				tab.setAttribute('aria-selected', String(agent === active));
				tab.tabIndex = agent === focusable ? 0 : -1;
			}
		}));

		// An agent at work shows so in its tab, also while another agent's chat is shown.
		this._register(autorun(reader => {
			const working = new Set<string>();
			for (const model of this._chatService.chatModels.read(reader)) {
				if (model.requestInProgress.read(reader)) {
					working.add(getChatSessionType(model.sessionResource));
				}
			}
			for (const [agent, tab] of this._tabs) {
				tab.classList.toggle('working', working.has(agent));
				const name = getAgentSessionProviderName(agent);
				tab.setAttribute('aria-label', working.has(agent) ? localize('chatAgentTabWorking', "{0}, working", name) : name);
			}
		}));
	}

	override focus(): void {
		[...this._tabs.values()].find(tab => tab.tabIndex === 0)?.focus();
	}

	override setFocusable(): void { }

	private _updateAvailability(): void {
		for (const [agent, tab] of this._tabs) {
			tab.hidden = !this._chatSessionsService.getChatSessionContribution(agent);
		}
	}

	private _onKeyDown(e: KeyboardEvent): void {
		const event = new StandardKeyboardEvent(e);
		const step = event.equals(KeyCode.RightArrow) ? 1 : event.equals(KeyCode.LeftArrow) ? -1 : 0;
		const tabs = [...this._tabs.values()].filter(tab => !tab.hidden);
		const next = tabs[tabs.findIndex(tab => tab === e.target) + step];
		if (step && next) {
			EventHelper.stop(e, true);
			next.focus();
		}
	}
}
