/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { toDisposable } from '../../../../base/common/lifecycle.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { NullLogService } from '../../../log/common/log.js';
import { AntigravityToolServer, isClientToolServerName } from '../../node/antigravity/antigravityToolServer.js';
import { ClientToolCalls } from '../../node/shared/clientToolCalls.js';

suite('Antigravity client tools', () => {

	const disposables = ensureNoDisposablesAreLeakedInTestSuite();

	test('serves the tools over MCP, only to who knows the token', async () => {
		const server = new AntigravityToolServer(async (sessionId, name, args) => {
			if (name === 'fails') {
				throw new Error('failed');
			}
			return { content: [{ type: 'text', text: JSON.stringify({ sessionId, name, args }) }] };
		}, new NullLogService());
		disposables.add(toDisposable(() => server.dispose()));

		const tool = { name: 'open', description: 'Opens a page' };
		const { url, headers } = await server.serve([tool]);
		const post = (body: object, token = headers[0].value) => fetch(url, { method: 'POST', body: JSON.stringify(body), headers: { [headers[0].name]: token } });
		const rpc = async (method: string, params: object) => (await post({ jsonrpc: '2.0', id: 1, method, params })).json();
		const meta = { 'antigravity.google/conversation_id': 'session-1' };

		assert.deepStrictEqual({
			sameTools: (await server.serve([{ ...tool }])).url === url,
			otherTools: (await server.serve([])).url === url,
			unauthorized: (await post({ id: 1, method: 'tools/list' }, 'Bearer wrong')).status,
			notification: (await post({ method: 'notifications/initialized' })).status,
			list: (await rpc('tools/list', {})).result,
			call: (await rpc('tools/call', { name: 'open', arguments: { a: 1 }, _meta: meta })).result,
			failure: (await rpc('tools/call', { name: 'fails', _meta: meta })).result,
			names: ['vscode_client', 'vscode_client_41372ff2', 'vscode', 'vscode_client_other', undefined].map(isClientToolServerName),
		}, {
			sameTools: true,
			otherTools: false,
			unauthorized: 401,
			notification: 202,
			list: { tools: [{ name: 'open', description: 'Opens a page', inputSchema: { type: 'object' } }] },
			call: { content: [{ type: 'text', text: '{"sessionId":"session-1","name":"open","args":{"a":1}}' }] },
			failure: { content: [{ type: 'text', text: 'failed' }], isError: true },
			names: [true, true, false, false, false],
		});
	});

	test('keeps a result that arrives before it is asked for', async () => {
		const calls = new ClientToolCalls();
		const result = { content: [{ type: 'text' as const, text: 'done' }] };
		const log: string[] = [];

		const approved = await calls.requestPermission('approved', async () => calls.complete('approved', result));
		const denied = await calls.requestPermission('denied', async () => false);
		const early = await calls.awaitResult('approved', () => log.push('run approved'));
		const unasked = calls.awaitResult('unasked', () => log.push('run unasked'));
		calls.complete('unasked', result);
		const cancelled = calls.awaitResult('cancelled', () => log.push('run cancelled')).then(() => false, () => true);
		calls.cancelAll();

		assert.deepStrictEqual({ approved, denied, early, unasked: await unasked, cancelled: await cancelled, log }, {
			approved: true, denied: false, early: result, unasked: result, cancelled: true, log: ['run unasked', 'run cancelled'],
		});
	});
});
