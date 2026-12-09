/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/chatStatus.css';
import { $, append, clearNode, disposableWindowInterval } from '../../../../../base/browser/dom.js';
import { mainWindow } from '../../../../../base/browser/window.js';
import { ActionBar } from '../../../../../base/browser/ui/actionbar/actionbar.js';
import { toAction } from '../../../../../base/common/actions.js';
import { CancellationToken } from '../../../../../base/common/cancellation.js';
import { Codicon } from '../../../../../base/common/codicons.js';
import { safeIntl } from '../../../../../base/common/date.js';
import { Emitter } from '../../../../../base/common/event.js';
import { Disposable, DisposableStore, MutableDisposable } from '../../../../../base/common/lifecycle.js';
import { equals } from '../../../../../base/common/objects.js';
import { language } from '../../../../../base/common/platform.js';
import { ThemeIcon } from '../../../../../base/common/themables.js';
import { localize } from '../../../../../nls.js';
import { getActiveAgentAccount, readAgentAccounts, type IAgentAccount, type IAgentUsageLimit } from '../../../../../platform/agentHost/common/agentAccounts.js';
import { ANTIGRAVITY_AGENT_PROVIDER_ID, CLAUDE_AGENT_PROVIDER_ID } from '../../../../../platform/agentHost/common/agent.js';
import { IAgentHostService } from '../../../../../platform/agentHost/common/agentService.js';
import { ChatAIDisabledSettingId } from '../../../../../platform/chat/common/chatSettings.js';
import { ICommandService } from '../../../../../platform/commands/common/commands.js';
import { IConfigurationService } from '../../../../../platform/configuration/common/configuration.js';
import { IHoverService, nativeHoverDelegate } from '../../../../../platform/hover/browser/hover.js';
import { IWorkbenchContribution } from '../../../../common/contributions.js';
import { IStatusbarEntry, IStatusbarEntryAccessor, IStatusbarService, ShowTooltipCommand, StatusbarAlignment, StatusbarEntryKind } from '../../../../services/statusbar/browser/statusbar.js';
import { AICustomizationManagementSection } from '../../common/aiCustomizationWorkspaceService.js';
import { SessionType } from '../../common/chatSessionsService.js';
import { SWITCH_AGENT_ACCOUNT_COMMAND_ID } from '../actions/chatAgentAccountActions.js';
import { AICustomizationManagementCommands } from '../aiCustomization/aiCustomizationManagement.js';
import { CODEX_STATUS_BAR_ENTRY_ID } from './codexStatusEntry.js';

/** An agent whose account, and the limits on its use, the agent host publishes. */
interface IUsageAgent {
	readonly provider: string;
	readonly sessionType: string;
	readonly entryId: string;
	/** On which side of the Codex entry this one is, as the agents' tabs are in the chat. */
	readonly alignment: StatusbarAlignment;
	readonly icon: ThemeIcon;
	readonly name: string;
}

/** Shows an agent's limits in the status bar, and how much of each is used when hovered, as the Codex entry does. */
abstract class AgentUsageStatusBarEntry extends Disposable implements IWorkbenchContribution {

	private readonly entry = this._register(new MutableDisposable<IStatusbarEntryAccessor>());
	private readonly entryAnchor = $('span');
	private readonly onDidChangeAccount = this._register(new Emitter<void>());
	private account: IAgentAccount | undefined;

	constructor(
		private readonly agent: IUsageAgent,
		private readonly agentHostService: IAgentHostService,
		private readonly commandService: ICommandService,
		private readonly configurationService: IConfigurationService,
		private readonly hoverService: IHoverService,
		private readonly statusbarService: IStatusbarService,
	) {
		super();

		const rootStateListener = this._register(new MutableDisposable());
		const bindRootState = () => {
			rootStateListener.value = this.agentHostService.rootState.onDidChange(() => this.update());
			this.update();
		};
		bindRootState();
		this._register(this.agentHostService.onAgentHostStart(bindRootState));
		this._register(this.configurationService.onDidChangeConfiguration(event => {
			if (event.affectsConfiguration(ChatAIDisabledSettingId)) {
				this.update();
			}
		}));
	}

	private update(): void {
		const state = this.agentHostService.rootState.value;
		const account = getActiveAgentAccount(readAgentAccounts(state instanceof Error ? undefined : state, this.agent.provider));
		const visible = !!account?.label && this.configurationService.getValue<boolean>(ChatAIDisabledSettingId) !== true;
		if (!visible) {
			this.account = undefined;
			this.entry.clear();
			return;
		}
		if (this.entry.value && equals(account, this.account)) {
			return;
		}
		this.account = account;
		this.onDidChangeAccount.fire();
		const properties = this.getEntryProperties(account);
		if (this.entry.value) {
			this.entry.value.update(properties);
		} else {
			this.entry.value = this.statusbarService.addEntry(properties, this.agent.entryId, StatusbarAlignment.RIGHT, {
				location: { id: CODEX_STATUS_BAR_ENTRY_ID, priority: 100.1 },
				alignment: this.agent.alignment,
			});
		}
	}

	private getEntryProperties(account: IAgentAccount): IStatusbarEntry {
		const icon = `$(${this.agent.icon.id})`;
		const limitReached = account.limits?.some(limit => limit.usedPercent >= 100);
		let kind: StatusbarEntryKind | undefined;
		let text = icon;
		let ariaLabel = localize('agentUsage.statusAria', "{0} status", this.agent.name);
		if (limitReached) {
			text = `${icon} ${localize('agentUsage.limitReached', "Limit reached")}`;
			ariaLabel = localize('agentUsage.limitReachedAria', "{0} limit reached", this.agent.name);
			kind = 'prominent';
		}
		return {
			name: localize('agentUsage.status', "{0} Status", this.agent.name),
			text,
			ariaLabel,
			command: ShowTooltipCommand,
			showInAllWindows: true,
			kind,
			content: this.entryAnchor,
			tooltip: { element: token => this.createDashboard(token) },
		};
	}

	private createDashboard(token: CancellationToken): HTMLElement {
		const store = new DisposableStore();
		store.add(token.onCancellationRequested(() => store.dispose()));
		const dashboard = new AgentUsageDashboard(this.agent, this.commandService, this.hoverService);
		store.add(dashboard);
		const render = () => this.account && dashboard.render(this.account);
		render();
		store.add(this.onDidChangeAccount.event(render));
		// The hover isn't always disposed when its element is removed, as for the Codex entry. See #257923.
		store.add(disposableWindowInterval(mainWindow, () => {
			if (!dashboard.element.isConnected) {
				store.dispose();
			}
		}, 2000));
		return dashboard.element;
	}
}

class AgentUsageDashboard extends Disposable {

	readonly element = $('div.chat-status-bar-entry-tooltip.codex-status-bar-entry-tooltip.agent-usage-tooltip');

	private readonly contentStore = this._register(new DisposableStore());
	private readonly dateFormatter = safeIntl.DateTimeFormat(language, { month: 'short', day: 'numeric' });
	private readonly timeFormatter = safeIntl.DateTimeFormat(language, { hour: 'numeric', minute: 'numeric' });
	private readonly percentageFormatter = safeIntl.NumberFormat(language, { maximumFractionDigits: 0, minimumFractionDigits: 0 });

	constructor(
		private readonly agent: IUsageAgent,
		private readonly commandService: ICommandService,
		private readonly hoverService: IHoverService,
	) {
		super();
	}

	render(account: IAgentAccount): void {
		this.contentStore.clear();
		clearNode(this.element);

		const header = append(this.element, $('div.header.codex-account-header'));
		const accountIcon = append(header, $('span.codex-account-icon', { 'aria-hidden': 'true' }));
		accountIcon.classList.add(...ThemeIcon.asClassNameArray(this.agent.icon));
		const details = append(header, $('div.codex-account-details'));
		const accountName = account.label ?? this.agent.name;
		const accountNameElement = append(details, $('span.codex-account-email', undefined, accountName));
		this.contentStore.add(this.hoverService.setupDelayedHover(accountNameElement, { content: accountName }));
		// Antigravity's plan sums up its limits, which follow
		const plan = account.limits?.length && this.agent.provider === ANTIGRAVITY_AGENT_PROVIDER_ID ? undefined : account.plan;
		if (plan) {
			const planElement = append(details, $('span.codex-account-plan', undefined, plan));
			this.contentStore.add(this.hoverService.setupDelayedHover(planElement, { content: plan }));
		}

		const toolbar = this.contentStore.add(new ActionBar(header, { hoverDelegate: nativeHoverDelegate }));
		toolbar.push(toAction({
			id: `${this.agent.entryId}.switchAccount`,
			label: localize('agentUsage.switchAccount', "Switch {0} Account", this.agent.name),
			class: ThemeIcon.asClassName(Codicon.account),
			run: () => {
				this.hoverService.hideHover(true);
				return this.commandService.executeCommand(SWITCH_AGENT_ACCOUNT_COMMAND_ID, this.agent.provider);
			},
		}), { icon: true, label: false });
		toolbar.push(toAction({
			id: `${this.agent.entryId}.openAgentCustomizations`,
			label: localize('agentUsage.openCustomizations', "Agent Customizations for {0}", this.agent.name),
			class: ThemeIcon.asClassName(Codicon.settingsGear),
			run: () => {
				this.hoverService.hideHover(true);
				return this.commandService.executeCommand(AICustomizationManagementCommands.OpenEditor, {
					sessionType: this.agent.sessionType,
					section: AICustomizationManagementSection.HarnessSettings,
				});
			},
		}), { icon: true, label: false });

		if (!account.limits?.length) {
			append(this.element, $('div.description', undefined, localize('agentUsage.unavailable', "Usage information is not available.")));
			return;
		}
		let group: string | undefined;
		for (const limit of account.limits) {
			if (limit.group && limit.group !== group) {
				append(this.element, $('div.agent-usage-group', undefined, limit.group));
			}
			group = limit.group;
			this.appendLimit(limit);
		}
	}

	private appendLimit(limit: IAgentUsageLimit): void {
		const label = limit.label;
		const usedPercent = Math.min(100, Math.max(0, limit.usedPercent));
		const percentage = this.percentageFormatter.value.format(Math.floor(usedPercent));
		const resetLabel = limit.resetsAt ? this.formatResetLabel(limit.resetsAt) : undefined;
		const quotaBit = $('div.quota-bit');
		quotaBit.style.width = `${usedPercent}%`;
		append(this.element, $('div.quota-indicator.codex-rate-limit', {
			role: 'group',
			'aria-label': limit.group
				? localize('agentUsage.groupLimitAria', "{0}, {1}: {2}% used. {3}", limit.group, label, percentage, resetLabel ?? '')
				: localize('agentUsage.limitAria', "{0}: {1}% used. {2}", label, percentage, resetLabel ?? ''),
		},
			$('div.quota-title', undefined,
				$('span', undefined, label),
				...(resetLabel ? [$('span.quota-reset', undefined, resetLabel)] : []),
			),
			$('div.quota-details', undefined,
				$('div.quota-percentage', undefined,
					$('span.quota-value', undefined, localize('agentUsage.limitValue', "{0}%", percentage)),
					$('span.quota-value-suffix', undefined, localize('agentUsage.limitUsed', "used")),
				),
			),
			$('div.quota-bar', { 'aria-hidden': 'true' }, quotaBit),
		));
	}

	private formatResetLabel(resetsAt: number): string {
		const date = new Date(resetsAt);
		return localize('agentUsage.reset', "Resets {0} at {1}", this.dateFormatter.value.format(date), this.timeFormatter.value.format(date));
	}
}

export class ClaudeUsageStatusBarEntry extends AgentUsageStatusBarEntry {

	static readonly ID = 'workbench.contrib.claudeUsageStatusBarEntry';

	constructor(
		@IAgentHostService agentHostService: IAgentHostService,
		@ICommandService commandService: ICommandService,
		@IConfigurationService configurationService: IConfigurationService,
		@IHoverService hoverService: IHoverService,
		@IStatusbarService statusbarService: IStatusbarService,
	) {
		super({
			provider: CLAUDE_AGENT_PROVIDER_ID,
			sessionType: SessionType.AgentHostClaude,
			entryId: 'claude.statusBarEntry',
			alignment: StatusbarAlignment.RIGHT,
			icon: Codicon.claude,
			name: 'Claude',
		}, agentHostService, commandService, configurationService, hoverService, statusbarService);
	}
}

export class AntigravityUsageStatusBarEntry extends AgentUsageStatusBarEntry {

	static readonly ID = 'workbench.contrib.antigravityUsageStatusBarEntry';

	constructor(
		@IAgentHostService agentHostService: IAgentHostService,
		@ICommandService commandService: ICommandService,
		@IConfigurationService configurationService: IConfigurationService,
		@IHoverService hoverService: IHoverService,
		@IStatusbarService statusbarService: IStatusbarService,
	) {
		super({
			provider: ANTIGRAVITY_AGENT_PROVIDER_ID,
			sessionType: SessionType.AgentHostAntigravity,
			entryId: 'antigravity.statusBarEntry',
			alignment: StatusbarAlignment.LEFT,
			// Shown as Antigravity's arch, which is not among the icons
			icon: Codicon.agent,
			name: 'Antigravity',
		}, agentHostService, commandService, configurationService, hoverService, statusbarService);
	}
}
