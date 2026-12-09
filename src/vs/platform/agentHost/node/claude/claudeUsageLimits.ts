/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { Query, SDKControlGetUsageResponse } from '@anthropic-ai/claude-agent-sdk';
import { localize } from '../../../../nls.js';
import type { ILogService } from '../../../log/common/log.js';
import type { IAgentUsageLimit } from '../../common/agentAccounts.js';

interface IClaudeRateLimitWindow {
	readonly utilization: number | null;
	readonly resets_at: string | null;
}

/** The limits of a Claude subscription, from what the SDK reports of its use, or `undefined` if none apply. */
export function toClaudeUsageLimits(usage: Pick<SDKControlGetUsageResponse, 'rate_limits_available' | 'rate_limits'>): IAgentUsageLimit[] | undefined {
	const rateLimits = usage.rate_limits;
	if (!usage.rate_limits_available || !rateLimits) {
		return undefined;
	}
	const limits: IAgentUsageLimit[] = [];
	const add = (label: string, window: IClaudeRateLimitWindow | null | undefined) => {
		if (typeof window?.utilization === 'number') {
			const resetsAt = window.resets_at ? Date.parse(window.resets_at) : NaN;
			limits.push({ label, usedPercent: window.utilization, ...(isNaN(resetsAt) ? {} : { resetsAt }) });
		}
	};
	add(localize('claude.fiveHourLimit', "5-Hour Limit"), rateLimits.five_hour);
	add(localize('claude.weeklyLimit', "Weekly Limit"), rateLimits.seven_day);
	add(localize('claude.weeklyOpusLimit', "Weekly Opus Limit"), rateLimits.seven_day_opus);
	add(localize('claude.weeklySonnetLimit', "Weekly Sonnet Limit"), rateLimits.seven_day_sonnet);
	for (const scoped of rateLimits.model_scoped ?? []) {
		add(localize('claude.modelLimit', "{0} Limit", scoped.display_name), scoped);
	}
	if (rateLimits.extra_usage?.is_enabled) {
		add(localize('claude.extraUsage', "Extra Usage This Month"), { utilization: rateLimits.extra_usage.utilization, resets_at: null });
	}
	return limits;
}

/** What the SDK reports of the use of the account, or `undefined` if it can't, which isn't worth failing for. */
export async function readClaudeUsage(query: Pick<Query, 'usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET'>, logService: ILogService): Promise<SDKControlGetUsageResponse | undefined> {
	try {
		return await query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true });
	} catch (error) {
		logService.warn('[Claude] Failed to read the usage', error);
		return undefined;
	}
}
