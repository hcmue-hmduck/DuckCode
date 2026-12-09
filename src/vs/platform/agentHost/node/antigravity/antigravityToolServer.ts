/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type * as http from 'http';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { ILogService } from '../../../log/common/log.js';
import type { ToolDefinition } from '../../common/state/protocol/state.js';
import { structuralToolsEqual } from '../activeClientState.js';
import { LoopbackProxyServer, readProxyRequestBody, type ILoopbackProxyRuntime } from '../shared/loopbackProxyServer.js';

/** The name under which Antigravity knows the tools of the client. */
const SERVER_NAME = 'vscode_client';

/** Where Antigravity tells which of its sessions calls a tool. */
const SESSION_META_KEY = 'antigravity.google/conversation_id';

/** Whether Antigravity means the tools of the client. It adds a suffix when its sessions have different servers of that name. */
export function isClientToolServerName(name: unknown): boolean {
	return typeof name === 'string' && /^vscode_client(?:_[0-9a-f]+)?$/.test(name);
}

type CallTool = (sessionId: string, name: string, args: Record<string, unknown>) => Promise<CallToolResult>;

/** An MCP server as `session/new` of the Agent Client Protocol takes it. */
export interface IAcpHttpMcpServer {
	readonly type: 'http';
	readonly name: string;
	readonly url: string;
	readonly headers: readonly { readonly name: string; readonly value: string }[];
}

interface IRpcRequest {
	readonly id?: string | number;
	readonly method?: string;
	readonly params?: { readonly protocolVersion?: string; readonly name?: string; readonly arguments?: Record<string, unknown>; readonly _meta?: Record<string, unknown> };
}

/**
 * Serves the tools of the client to the Antigravity process over MCP. Sessions with
 * the same tools share a path, as Antigravity renames servers that differ only in their URL.
 */
export class AntigravityToolServer extends LoopbackProxyServer<void> {

	private readonly _toolsByPath = new Map<string, readonly ToolDefinition[]>();

	constructor(
		private readonly _callTool: CallTool,
		@ILogService logService: ILogService,
	) {
		super('AntigravityToolServer', logService);
	}

	protected createState(): void { }

	/** The server for a session with these tools. It runs until this is disposed. */
	async serve(tools: readonly ToolDefinition[]): Promise<IAcpHttpMcpServer> {
		const { runtime } = await this.acquire();
		let path = [...this._toolsByPath].find(([, other]) => structuralToolsEqual(tools, other))?.[0];
		if (!path) {
			path = `/${generateUuid()}`;
			this._toolsByPath.set(path, tools);
		}
		return {
			type: 'http',
			name: SERVER_NAME,
			url: runtime.baseUrl + path,
			headers: [{ name: 'Authorization', value: `Bearer ${runtime.nonce}` }],
		};
	}

	protected async handleRequest(req: http.IncomingMessage, res: http.ServerResponse, runtime: ILoopbackProxyRuntime<void>): Promise<void> {
		if (req.headers.authorization !== `Bearer ${runtime.nonce}`) {
			res.writeHead(401).end();
			return;
		}
		const tools = this._toolsByPath.get(req.url ?? '');
		if (!tools) {
			res.writeHead(404).end();
			return;
		}
		if (req.method !== 'POST') {
			res.writeHead(405).end();
			return;
		}
		let request: IRpcRequest;
		try {
			request = JSON.parse(await readProxyRequestBody(req));
		} catch {
			res.writeHead(400).end();
			return;
		}
		if (request.id === undefined) {
			res.writeHead(202).end();
			return;
		}
		const response = await this._handleRpc(tools, request);
		if (!res.destroyed) {
			res.writeHead(200, { 'Content-Type': 'application/json' });
			res.end(JSON.stringify({ jsonrpc: '2.0', id: request.id, ...response }));
		}
	}

	private async _handleRpc(tools: readonly ToolDefinition[], { method, params }: IRpcRequest): Promise<object> {
		switch (method) {
			case 'initialize':
				return { result: { protocolVersion: params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: SERVER_NAME, version: '1.0.0' } } };
			case 'ping':
				return { result: {} };
			case 'tools/list':
				return { result: { tools: tools.map(({ name, title, description, inputSchema }) => ({ name, title, description, inputSchema: inputSchema ?? { type: 'object' } })) } };
			case 'tools/call':
				try {
					const { _meta: meta } = params ?? {};
					return { result: await this._callTool(String(meta?.[SESSION_META_KEY]), params?.name ?? '', params?.arguments ?? {}) };
				} catch (error) {
					return { result: { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true } };
				}
			default:
				return { error: { code: -32601, message: `Method not found: ${method}` } };
		}
	}
}
