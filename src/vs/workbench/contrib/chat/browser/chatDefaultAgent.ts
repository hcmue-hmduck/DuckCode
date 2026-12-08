/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { MarkdownString } from '../../../../base/common/htmlContent.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { localize } from '../../../../nls.js';
import { nullExtensionDescription } from '../../../services/extensions/common/extensions.js';
import { IWorkbenchContribution } from '../../../common/contributions.js';
import { ChatAgentLocation, ChatModeKind } from '../common/constants.js';
import { IChatAgentImplementation, IChatAgentService } from '../common/participants/chatAgents.js';

/**
 * Registers the default agent that chat needs to be available at all. It takes the place of
 * Copilot, which is not part of this build: requests go to the agent picked in the chat input
 * (Claude, Codex or Antigravity), so this one only answers when none of them could be opened.
 */
export class ChatDefaultAgentContribution extends Disposable implements IWorkbenchContribution {

	static readonly ID = 'workbench.contrib.chatDefaultAgent';

	constructor(
		@IChatAgentService chatAgentService: IChatAgentService,
	) {
		super();

		const implementation: IChatAgentImplementation = {
			invoke: async (_request, progress) => {
				progress([{ kind: 'markdownContent', content: new MarkdownString(localize('chatDefaultAgent.pickAgent', "Pick an agent below the chat input to start.")) }]);
				return {};
			}
		};
		for (const mode of [ChatModeKind.Ask, ChatModeKind.Edit, ChatModeKind.Agent]) {
			const id = `default.${mode}`;
			this._register(chatAgentService.registerAgent(id, {
				id,
				name: 'agent',
				isDefault: true,
				isCore: true,
				modes: [mode],
				slashCommands: [],
				disambiguation: [],
				locations: [ChatAgentLocation.Chat],
				metadata: {},
				description: '',
				extensionId: nullExtensionDescription.identifier,
				extensionVersion: undefined,
				extensionDisplayName: nullExtensionDescription.name,
				extensionPublisherId: nullExtensionDescription.publisher,
			}));
			this._register(chatAgentService.registerAgentImplementation(id, implementation));
		}
	}
}
