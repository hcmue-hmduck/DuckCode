/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { localize } from '../../../../nls.js';
import type { IAgentUsageLimit } from '../../common/agentAccounts.js';

/** What remains of an Antigravity account's quota. */
export interface IAntigravityQuota {
	/** In short, what remains for each group of models. */
	readonly plan: string | undefined;
	readonly limits: readonly IAgentUsageLimit[];
}

/**
 * Reads what `agy usage` prints: a line for each limit, of the group of models it applies to, the limit, the percentage
 * that remains and when it resets, separated by tabs.
 */
export function parseAntigravityQuota(output: string): IAntigravityQuota {
	const limits: IAgentUsageLimit[] = [];
	const remaining = new Map<string, number>();
	for (const line of output.split(/\r?\n/)) {
		const [group = '', label = '', percent = '', reset = ''] = line.split('\t').map(column => column.trim());
		if (!/^\d+(?:\.\d+)?%$/.test(percent)) {
			continue;
		}
		const left = parseFloat(percent);
		const name = group.replace(/ models$/i, '');
		remaining.set(name, Math.min(left, remaining.get(name) ?? 100));
		// A limit that was never used resets at the epoch
		const resetsAt = Date.parse(reset);
		limits.push({
			label: getLimitLabel(label.replace(/ remaining$/i, '')),
			group: name,
			usedPercent: Math.max(0, 100 - left),
			...(resetsAt > 0 ? { resetsAt } : {}),
		});
	}
	const plan = [...remaining].map(([name, percent]) => localize('antigravity.quota', "{0} {1}% left", name, percent)).join(', ');
	return { plan: plan || undefined, limits };
}

function getLimitLabel(label: string): string {
	switch (label.toLowerCase()) {
		case 'weekly limit': return localize('antigravity.weeklyLimit', "Weekly Limit");
		case 'five hour limit': return localize('antigravity.fiveHourLimit', "5-Hour Limit");
		default: return label;
	}
}
