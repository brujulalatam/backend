import { describe, expect, it } from 'vitest';
import { Context } from '@/common/context';
import { CodeInvalidParams, CodeMethodNotFound, CodePodError, JsonRpcError, responseToJSON, type Request } from '@/jsonrpc/jsonrpc';
import { McpHandler } from '@/mcp/handler';
import {
  Version,
  newCallToolErrorResult,
  newCallToolResult,
  newCallToolResultFromJSON,
  newTextResult,
  type CallToolResult,
  type InitializeResult,
  type ListToolsResult,
} from '@/mcp/protocol';
import type { ToolInfo } from '@/registry/registry';
import type { Registry } from '@/registry/registry';
import type { Router } from '@/router/router';

// Go: internal/mcp/mcp_test.go.
function mockRegistry(tools: ToolInfo[] = []): Registry {
  return { allTools: () => tools } as unknown as Registry;
}

function mockRouter(result?: unknown, err?: Error): Router & { calls: { name: string; args: unknown }[] } {
  const calls: { name: string; args: unknown }[] = [];
  return {
    calls,
    callTool: async (_ctx: Context, name: string, args: unknown) => {
      calls.push({ name, args });
      if (err) throw err;
      return result;
    },
  } as unknown as Router & { calls: { name: string; args: unknown }[] };
}

const req = (method: string, params?: unknown, id: Request['id'] = 1): Request => ({
  jsonrpc: '2.0',
  id,
  method,
  ...(params === undefined ? {} : { params }),
});
const bg = Context.background();

describe('McpHandler', () => {
  it('NewHandler keeps its dependencies', () => {
    const reg = mockRegistry();
    const rtr = mockRouter();
    const h = new McpHandler(reg, rtr, undefined, undefined);
    const fields = h as unknown as { registry: unknown; router: unknown };
    expect(fields.registry).toBe(reg);
    expect(fields.router).toBe(rtr);
  });

  it('initialize', async () => {
    const h = new McpHandler(mockRegistry(), mockRouter(), undefined, undefined);
    const resp = await h.handle(bg, req('initialize', { protocolVersion: '2024-11-05', clientInfo: { name: 'test' } }));
    expect(resp).toBeDefined();
    expect(resp!.error).toBeUndefined();
    const result = resp!.result as InitializeResult;
    expect(result.serverInfo.name).toBe('mcp-meta');
    expect(result.serverInfo.version).toBe(Version);
    expect(JSON.stringify(responseToJSON(resp!))).toBe(
      '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2024-11-05","capabilities":{"tools":{"listChanged":true}},"serverInfo":{"name":"mcp-meta","version":"0.1.0"}}}',
    );
    expect(h.initialized).toBe(true);
  });

  it('initialize rejects non-object params', async () => {
    const h = new McpHandler(mockRegistry(), mockRouter(), undefined, undefined);
    const resp = await h.handle(bg, req('initialize', [1]));
    expect(resp!.error).toEqual({ code: CodeInvalidParams, message: 'invalid initialize params: json: cannot unmarshal array into Go value of type mcp.InitializeParams' });
  });

  it('ping', async () => {
    const h = new McpHandler(mockRegistry(), mockRouter(), undefined, undefined);
    const resp = await h.handle(bg, req('ping'));
    expect(resp!.error).toBeUndefined();
    expect(JSON.stringify(resp!.result)).toBe('{}');
  });

  it('tools/list', async () => {
    const h = new McpHandler(
      mockRegistry([
        { name: 'tool1', description: 'Tool 1', inputSchema: { type: 'object' } },
        { name: 'tool2', description: 'Tool 2', inputSchema: { type: 'object' } },
      ]),
      mockRouter(),
      undefined,
      undefined,
    );
    const resp = await h.handle(bg, req('tools/list'));
    expect(resp!.error).toBeUndefined();
    expect((resp!.result as ListToolsResult).tools).toHaveLength(2);
  });

  it('tools/call', async () => {
    const rtr = mockRouter({ message: 'Hello, World!' });
    const h = new McpHandler(mockRegistry(), rtr, undefined, undefined);
    const resp = await h.handle(bg, req('tools/call', { name: 'hello', arguments: { name: 'World' } }));
    expect(resp!.error).toBeUndefined();
    const result = resp!.result as CallToolResult;
    expect(result.content.length).toBeGreaterThan(0);
    expect(result.content[0]).toEqual({ type: 'text', text: '{"message":"Hello, World!"}' });
    expect(rtr.calls).toEqual([{ name: 'hello', args: { name: 'World' } }]);
  });

  it('tools/call matches field names case-insensitively like encoding/json', async () => {
    const rtr = mockRouter(1);
    const h = new McpHandler(mockRegistry(), rtr, undefined, undefined);
    await h.handle(bg, req('tools/call', { NAME: 'x', Arguments: { a: 1 } }));
    expect(rtr.calls).toEqual([{ name: 'x', args: { a: 1 } }]);
  });

  it('tools/call: invalid params', async () => {
    // Go feeds the raw bytes `{invalid}`; the TS handler receives parsed params, so a non-object stands in for them.
    const h = new McpHandler(mockRegistry(), mockRouter(), undefined, undefined);
    const resp = await h.handle(bg, req('tools/call', 'invalid'));
    expect(resp!.error?.code).toBe(CodeInvalidParams);
    expect(resp!.error?.message).toBe('invalid tools/call params: json: cannot unmarshal string into Go value of type mcp.CallToolParams');

    const missing = await h.handle(bg, req('tools/call'));
    expect(missing!.error).toEqual({ code: CodeInvalidParams, message: 'invalid tools/call params: unexpected end of JSON input' });

    const badName = await h.handle(bg, req('tools/call', { name: 5 }));
    expect(badName!.error?.message).toBe('invalid tools/call params: json: cannot unmarshal number into Go struct field CallToolParams.name of type string');
  });

  it('tools/call: router error', async () => {
    const h = new McpHandler(mockRegistry(), mockRouter(undefined, new JsonRpcError(CodeMethodNotFound, 'tool not found')), undefined, undefined);
    const resp = await h.handle(bg, req('tools/call', { name: 'unknown' }));
    expect(resp!.error).toEqual({ code: CodeMethodNotFound, message: 'tool not found' });
  });

  it('tools/call: plain router error becomes a pod error', async () => {
    const h = new McpHandler(mockRegistry(), mockRouter(undefined, new Error('boom')), undefined, undefined);
    const resp = await h.handle(bg, req('tools/call', { name: 'x' }));
    expect(resp!.error).toEqual({ code: CodePodError, message: 'boom' });
  });

  it('unknown method', async () => {
    const h = new McpHandler(mockRegistry(), mockRouter(), undefined, undefined);
    const resp = await h.handle(bg, req('unknown/method'));
    expect(resp!.error?.code).toBe(CodeMethodNotFound);
    expect(resp!.error?.message).toBe('unknown method: unknown/method');
  });

  it('notifications get no response', async () => {
    const h = new McpHandler(mockRegistry(), mockRouter(), undefined, undefined);
    expect(await h.handle(bg, req('notifications/initialized', undefined, null))).toBeUndefined();
  });
});

describe('MCP protocol types', () => {
  it('NewTextResult', () => {
    expect(newTextResult('hello')).toEqual({ type: 'text', text: 'hello' });
  });

  it('NewCallToolResult', () => {
    const r = newCallToolResult('success');
    expect(r.isError ?? false).toBe(false);
    expect(r.content).toHaveLength(1);
    expect(r.content[0].text).toBe('success');
  });

  it('NewCallToolErrorResult', () => {
    const r = newCallToolErrorResult('error message');
    expect(r.isError).toBe(true);
    expect(r.content).toHaveLength(1);
    expect(r.content[0].text).toBe('error message');
  });

  it('NewCallToolResultFromJSON', () => {
    const r = newCallToolResultFromJSON({ key: 'value' });
    expect(r.isError ?? false).toBe(false);
    expect(r.content).toHaveLength(1);
    expect(r.content[0].text).toBe('{"key":"value"}');
  });

  it('Version is set', () => {
    expect(Version).not.toBe('');
  });

  it('serializes like the Go structs', () => {
    const init: InitializeResult = {
      protocolVersion: '2024-11-05',
      capabilities: { tools: { listChanged: true } },
      serverInfo: { name: 'test', version: '1.0.0' },
    };
    const parsed = JSON.parse(JSON.stringify(init)) as InitializeResult;
    expect(parsed.serverInfo.name).toBe('test');
    expect(JSON.stringify({ tools: [{ name: 'tool1', description: 'desc', inputSchema: null }] } satisfies ListToolsResult)).toBe(
      '{"tools":[{"name":"tool1","description":"desc","inputSchema":null}]}',
    );
    expect(JSON.stringify({ name: 'test', arguments: { arg: 'value' } })).toBe('{"name":"test","arguments":{"arg":"value"}}');
    expect(JSON.stringify(newCallToolResult('result'))).toBe('{"content":[{"type":"text","text":"result"}]}');
    expect(JSON.stringify(newCallToolErrorResult(''))).toBe('{"content":[{"type":"text"}],"isError":true}');
  });
});
