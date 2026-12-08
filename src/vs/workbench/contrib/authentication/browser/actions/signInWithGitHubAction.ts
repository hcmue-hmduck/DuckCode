/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Event } from '../../../../../base/common/event.js';
import { Disposable } from '../../../../../base/common/lifecycle.js';
import { localize2 } from '../../../../../nls.js';
import { Action2, MenuId } from '../../../../../platform/actions/common/actions.js';
import { IContextKey, IContextKeyService, RawContextKey } from '../../../../../platform/contextkey/common/contextkey.js';
import { ServicesAccessor } from '../../../../../platform/instantiation/common/instantiation.js';
import { IWorkbenchContribution } from '../../../../common/contributions.js';
import { ILogService } from '../../../../../platform/log/common/log.js';
import { IAuthenticationService } from '../../../../services/authentication/common/authentication.js';

const GITHUB_PROVIDER_ID = 'github';
const GITHUB_SCOPES = ['read:user', 'user:email', 'repo', 'workflow'];

const SignedInToGitHubContext = new RawContextKey<boolean>('signedInToGitHub', false);

/**
 * Signs in to GitHub for Git and GitHub features.
 */
export class SignInWithGitHubAction extends Action2 {
	constructor() {
		super({
			id: 'workbench.action.signInWithGitHub',
			title: localize2('signInWithGitHub', "Sign In with GitHub..."),
			category: localize2('accounts', "Accounts"),
			f1: true,
			precondition: SignedInToGitHubContext.negate(),
			menu: {
				id: MenuId.AccountsContext,
				group: '1_signIn',
				when: SignedInToGitHubContext.negate(),
			},
		});
	}

	override async run(accessor: ServicesAccessor): Promise<void> {
		await accessor.get(IAuthenticationService).createSession(GITHUB_PROVIDER_ID, GITHUB_SCOPES, { activateImmediate: true });
	}
}

/**
 * Tracks whether there is a GitHub account, so that signing in is only offered without one.
 */
export class GitHubSignInStateContribution extends Disposable implements IWorkbenchContribution {

	static readonly ID = 'workbench.contrib.gitHubSignInState';

	private readonly _signedIn: IContextKey<boolean>;
	private _updateSequence = 0;

	constructor(
		@IAuthenticationService private readonly _authenticationService: IAuthenticationService,
		@IContextKeyService contextKeyService: IContextKeyService,
		@ILogService private readonly _logService: ILogService,
	) {
		super();
		this._signedIn = SignedInToGitHubContext.bindTo(contextKeyService);
		this._register(Event.filter(_authenticationService.onDidChangeSessions, e => e.providerId === GITHUB_PROVIDER_ID)(() => this._update()));
		this._register(Event.filter(_authenticationService.onDidRegisterAuthenticationProvider, e => e.id === GITHUB_PROVIDER_ID)(() => this._update()));
		if (_authenticationService.isAuthenticationProviderRegistered(GITHUB_PROVIDER_ID)) {
			this._update();
		}
	}

	private async _update(): Promise<void> {
		const sequence = ++this._updateSequence;
		try {
			const sessions = await this._authenticationService.getSessions(GITHUB_PROVIDER_ID);
			if (sequence === this._updateSequence && !this._store.isDisposed) {
				this._signedIn.set(sessions.length > 0);
			}
		} catch (error) {
			this._logService.warn('Failed to read the GitHub sign-in state', error);
		}
	}
}
