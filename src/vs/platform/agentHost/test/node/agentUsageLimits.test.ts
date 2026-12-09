/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { parseAntigravityQuota } from '../../node/antigravity/antigravityQuota.js';
import { toClaudeUsageLimits } from '../../node/claude/claudeUsageLimits.js';

suite('Agent usage limits', () => {

	ensureNoDisposablesAreLeakedInTestSuite();

	test('reads the limits that agy usage prints', () => {
		const output = [
			'Gemini Models\tWeekly Limit Remaining\t95%\t2026-12-14T15:48:08Z',
			'Gemini Models\tFive Hour Limit Remaining\t99%\t2026-12-09T09:58:36Z',
			'Claude and GPT models\tWeekly Limit Remaining\t82%\t2026-12-14T15:48:08Z',
			'Claude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z',
			'',
		].join('\n');
		assert.deepStrictEqual(parseAntigravityQuota(output), {
			plan: 'Gemini 95% left, Claude and GPT 82% left',
			limits: [
				{ label: 'Weekly Limit', group: 'Gemini', usedPercent: 5, resetsAt: Date.parse('2026-12-14T15:48:08Z') },
				{ label: '5-Hour Limit', group: 'Gemini', usedPercent: 1, resetsAt: Date.parse('2026-12-09T09:58:36Z') },
				{ label: 'Weekly Limit', group: 'Claude and GPT', usedPercent: 18, resetsAt: Date.parse('2026-12-14T15:48:08Z') },
				{ label: '5-Hour Limit', group: 'Claude and GPT', usedPercent: 0 },
			],
		});
	});

	test('reads nothing from what agy usage prints without limits', () => {
		assert.deepStrictEqual(parseAntigravityQuota('Not signed in\n'), { plan: undefined, limits: [] });
	});

	test('reads the limits of a Claude subscription', () => {
		assert.deepStrictEqual([
			toClaudeUsageLimits({
				rate_limits_available: true,
				rate_limits: {
					five_hour: { utilization: 12.5, resets_at: '2026-12-09T12:00:00Z' },
					seven_day: { utilization: 40, resets_at: null },
					seven_day_opus: null,
					model_scoped: [{ display_name: 'Fable', utilization: 3, resets_at: '2026-12-14T00:00:00Z' }],
					extra_usage: { is_enabled: false, monthly_limit: null, used_credits: null, utilization: 50 },
				},
			}),
			toClaudeUsageLimits({ rate_limits_available: false, rate_limits: null }),
		], [
			[
				{ label: '5-Hour Limit', usedPercent: 12.5, resetsAt: Date.parse('2026-12-09T12:00:00Z') },
				{ label: 'Weekly Limit', usedPercent: 40 },
				{ label: 'Fable Limit', usedPercent: 3, resetsAt: Date.parse('2026-12-14T00:00:00Z') },
			],
			undefined,
		]);
	});
});
