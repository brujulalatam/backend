import { goField } from '@/common/go-json';
import type { Context } from '@/common/context';
import type { Logger } from '@/common/logger';
import { CodeInternalError, CodeInvalidParams, CodeMethodNotFound, CodePodError, JsonRpcError, jsonKind, type Request, type Response } from '@/jsonrpc/jsonrpc';
import { Version, newCallToolResultFromJSON, type InitializeResult, type ListToolsResult } from '@/mcp/protocol';
import type { Registry } from '@/registry/registry';
import type { Router } from '@/router/router';
import type { Supervisor } from '@/supervisor/supervisor';

/** Handles MCP JSON-RPC requests: initialize, ping, tools/list, tools/call (Go: mcp.Handler). */
export class McpHandler {
  initialized = false;

  constructor(
    private readonly registry: Registry,
    private readonly router: Router,
    readonly supervisor: Supervisor | undefined,
    private readonly logger: Logger | undefined,
  ) {}

  /** Returns undefined for notifications (null id). */
  async handle(ctx: Context, req: Request): Promise<Response | undefined> {
    if (req.id === null) {
      this.handleNotification(req);
      return undefined;
    }
    const resp: Response = { jsonrpc: '2.0', id: req.id };
    try {
      const result = await this.dispatch(ctx, req.method, req.params);
      if (result !== undefined && result !== null) resp.result = result;
    } catch (err) {
      resp.error = err instanceof JsonRpcError ? err.toJSON() : { code: CodeInternalError, message: (err as Error).message };
    }
    return resp;
  }

  private dispatch(ctx: Context, method: string, params: unknown): Promise<unknown> {
    switch (method) {
      case 'initialize':
        return this.handleInitialize(params);
      case 'ping':
        return Promise.resolve({});
      case 'tools/list':
        return Promise.resolve(this.handleToolsList());
      case 'tools/call':
        return this.handleToolsCall(ctx, params);
      default:
        return Promise.reject(new JsonRpcError(CodeMethodNotFound, `unknown method: ${method}`));
    }
  }

  private handleNotification(req: Request): void {
    switch (req.method) {
      case 'notifications/initialized':
        this.logger?.info('client initialized');
        break;
      case 'notifications/cancelled':
        this.logger?.debug('request cancelled', { params: req.params === undefined ? '' : JSON.stringify(req.params) });
        break;
      default:
        this.logger?.debug('unknown notification', { method: req.method });
    }
  }

  private async handleInitialize(params: unknown): Promise<InitializeResult> {
    if (params !== undefined && params !== null && (typeof params !== 'object' || Array.isArray(params))) {
      throw new JsonRpcError(CodeInvalidParams, `invalid initialize params: json: cannot unmarshal ${jsonKind(params)} into Go value of type mcp.InitializeParams`);
    }
    this.initialized = true;
    return {
      protocolVersion: '2024-11-05',
      capabilities: { tools: { listChanged: true } },
      serverInfo: { name: 'mcp-meta', version: Version },
    };
  }

  private handleToolsList(): ListToolsResult {
    return { tools: this.registry.allTools().map((t) => ({ name: t.name, ...(t.description ? { description: t.description } : {}), inputSchema: t.inputSchema })) };
  }

  private async handleToolsCall(ctx: Context, params: unknown): Promise<unknown> {
    if (params === undefined) {
      throw new JsonRpcError(CodeInvalidParams, 'invalid tools/call params: unexpected end of JSON input');
    }
    if (params !== null && (typeof params !== 'object' || Array.isArray(params))) {
      throw new JsonRpcError(CodeInvalidParams, `invalid tools/call params: json: cannot unmarshal ${jsonKind(params)} into Go value of type mcp.CallToolParams`);
    }
    const p = (params ?? {}) as Record<string, unknown>;
    const rawName = goField(p, 'name');
    if (rawName !== undefined && rawName !== null && typeof rawName !== 'string') {
      throw new JsonRpcError(CodeInvalidParams, `invalid tools/call params: json: cannot unmarshal ${jsonKind(rawName)} into Go struct field CallToolParams.name of type string`);
    }
    const name = typeof rawName === 'string' ? rawName : '';
    const rawArgs = goField(p, 'arguments');
    const args = rawArgs === null ? undefined : rawArgs;
    let result: unknown;
    try {
      result = await this.router.callTool(ctx, name, args);
    } catch (err) {
      if (err instanceof JsonRpcError) throw err;
      throw new JsonRpcError(CodePodError, (err as Error).message);
    }
    return newCallToolResultFromJSON(result);
  }
}
