/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/chatAgentTabs.css';
import { $, addDisposableListener, append, EventType } from '../../../../../../base/browser/dom.js';
import { StandardKeyboardEvent } from '../../../../../../base/browser/keyboardEvent.js';
import { renderIcon } from '../../../../../../base/browser/ui/iconLabel/iconLabels.js';
import { Emitter, Event } from '../../../../../../base/common/event.js';
import { KeyCode } from '../../../../../../base/common/keyCodes.js';
import { Disposable } from '../../../../../../base/common/lifecycle.js';
import { autorun } from '../../../../../../base/common/observable.js';
import { localize } from '../../../../../../nls.js';
import { IChatService } from '../../../common/chatService/chatService.js';
import { IChatSessionsService, SessionType } from '../../../common/chatSessionsService.js';
import { getChatSessionType } from '../../../common/model/chatUri.js';
import { getAgentSessionProviderIcon, getAgentSessionProviderName } from '../../agentSessions/agentSessions.js';

/** The agents with a tab, in the order of their tabs. */
export const CHAT_TAB_AGENTS: readonly string[] = [SessionType.AgentHostClaude, SessionType.AgentHostCodex, SessionType.AgentHostAntigravity];

/** A tab for each agent, above the chat. */
export class ChatAgentTabs extends Disposable {

	/** The height of the visible tabs, which the CSS sets. */
	private static readonly HEIGHT = 36;

	private readonly _onDidChangeHeight = this._register(new Emitter<void>());
	readonly onDidChangeHeight = this._onDidChangeHeight.event;

	private readonly _container: HTMLElement;
	private readonly _tabs = new Map<string, HTMLButtonElement>();
	private _visible = false;

	constructor(
		parent: HTMLElement,
		private readonly _select: (agent: string) => void,
		@IChatSessionsService private readonly _chatSessionsService: IChatSessionsService,
		@IChatService chatService: IChatService,
	) {
		super();

		this._container = append(parent, $('.chat-agent-tabs', { role: 'tablist', 'aria-label': localize('chatAgentTabs', "Agents") }));
		for (const agent of CHAT_TAB_AGENTS) {
			const tab = append(this._container, $<HTMLButtonElement>('button.chat-agent-tab', { role: 'tab', type: 'button' }));
			append(tab, renderIcon(getAgentSessionProviderIcon(agent)));
			append(tab, $('span.chat-agent-tab-label', undefined, getAgentSessionProviderName(agent)));
			append(tab, $('span.chat-agent-tab-progress', { 'aria-hidden': 'true' }));
			this._register(addDisposableListener(tab, EventType.CLICK, () => this._select(agent)));
			this._tabs.set(agent, tab);
		}
		this._register(addDisposableListener(this._container, EventType.KEY_DOWN, e => this._onKeyDown(e)));

		this._register(Event.any<unknown>(this._chatSessionsService.onDidChangeAvailability, this._chatSessionsService.onDidChangeItemsProviders)(() => this._updateAvailability()));
		this._updateAvailability();
		this.setActive(undefined);

		// An agent at work shows so in its tab, also while another agent's chat is shown.
		this._register(autorun(reader => {
			const working = new Set<string>();
			for (const model of chatService.chatModels.read(reader)) {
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

	getHeight(): number {
		return this._visible ? ChatAgentTabs.HEIGHT : 0;
	}

	setActive(agent: string | undefined): void {
		const focusable = agent && this._tabs.has(agent) ? agent : CHAT_TAB_AGENTS[0];
		for (const [id, tab] of this._tabs) {
			tab.classList.toggle('active', id === agent);
			tab.setAttribute('aria-selected', String(id === agent));
			tab.tabIndex = id === focusable ? 0 : -1;
		}
	}

	private _updateAvailability(): void {
		let available = 0;
		for (const [agent, tab] of this._tabs) {
			tab.hidden = !this._chatSessionsService.getChatSessionContribution(agent);
			available += tab.hidden ? 0 : 1;
		}
		const visible = available > 1;
		if (this._visible !== visible) {
			this._visible = visible;
			this._container.classList.toggle('visible', visible);
			this._onDidChangeHeight.fire();
		}
	}

	private _onKeyDown(e: KeyboardEvent): void {
		const event = new StandardKeyboardEvent(e);
		const step = event.equals(KeyCode.RightArrow) ? 1 : event.equals(KeyCode.LeftArrow) ? -1 : 0;
		const tabs = [...this._tabs.values()].filter(tab => !tab.hidden);
		const index = tabs.findIndex(tab => tab === e.target);
		if (step && index !== -1) {
			event.preventDefault();
			tabs[(index + step + tabs.length) % tabs.length].focus();
		}
	}
}
