import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { ApiCore, type ApiConfig } from '@/api/api-core';
import { createApiApp } from '@/api/server';
import { discardLogger, type Logger } from '@/common/logger';
import { CodeMethodNotFound, JsonRpcError } from '@/jsonrpc/jsonrpc';
import type { McpHandler } from '@/mcp/handler';
import type { PodSpec, ToolDef } from '@/registry/manifest';
import type { Registry, ToolInfo } from '@/registry/registry';
import type { Router } from '@/router/router';
import { podSpec } from '@test/helpers/proc-pods';

/** A running Nest app on an ephemeral 127.0.0.1 port. */
export interface ApiHandle {
  url: string;
  core: ApiCore;
  close(): Promise<void>;
}

/** Builds the real Nest app for core and listens on 127.0.0.1:0. */
export async function startApi(core: ApiCore): Promise<ApiHandle> {
  const app = await createApiApp(core);
  await app.listen(0, '127.0.0.1');
  const server = app.getHttpServer() as Server;
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    core,
    close: async () => {
      server.closeAllConnections();
      await app.close();
      core.stop();
    },
  };
}

/** A stderr stand-in that keeps what was written (the ephemeral API key goes there). */
export class CaptureStream extends Writable {
  text = '';

  override _write(chunk: Buffer, _enc: BufferEncoding, cb: () => void): void {
    this.text += chunk.toString();
    cb();
  }

  /** The key from "EPHEMERAL_API_KEY=...". */
  ephemeralKey(): string {
    return /EPHEMERAL_API_KEY=(\S+)/.exec(this.text)?.[1] ?? '';
  }
}

/** Go's mockRegistry: a fixed tool list; resolveTool finds tools by exact name. */
export function mockRegistry(tools: ToolInfo[] = [], agentPods: PodSpec[] = []): Registry {
  const reg = {
    loadManifests: () => undefined,
    allTools: () => tools,
    resolveTool: (toolName: string): { spec: PodSpec; tool: ToolDef } => {
      const t = tools.find((x) => x.name === toolName);
      if (!t) throw new JsonRpcError(CodeMethodNotFound, 'tool not found');
      return { spec: podSpec({ name: 'test-pod' }), tool: { name: t.name, description: t.description ?? '', timeout: 0, inputSchema: t.inputSchema } };
    },
    getPodSpec: () => undefined,
    podsToPreWarm: () => [],
    validate: () => [],
    allAgentPods: () => agentPods,
    registerManifest: () => undefined,
    unregisterPod: () => undefined,
  };
  return reg as unknown as Registry;
}

/** Go's mockRouter: every call returns result or throws err. */
export function mockRouter(result?: unknown, err?: Error): Router & { calls: string[] } {
  const calls: string[] = [];
  const call = async (name: string): Promise<unknown> => {
    calls.push(name);
    if (err) throw err;
    return result;
  };
  const rtr = {
    calls,
    callTool: (_ctx: unknown, toolName: string) => call(toolName),
    internalCall: (_ctx: unknown, _source: string, targetTool: string) => call(targetTool),
    internalCallWithContract: (_ctx: unknown, _source: string, targetTool: string) => call(targetTool),
    setWarmPoolManager: () => undefined,
    getWarmPoolManager: () => undefined,
    getWarmPoolStatus: () => undefined,
    setCostTracker: () => undefined,
    subscribePoolProgress: () => () => undefined,
  };
  return rtr as unknown as Router & { calls: string[] };
}

/** Go's NewServer(reg, rtr, mcp, logger, cfg) for tests; the stderr capture receives the ephemeral key. */
export function newCore(
  registry: Registry,
  router: Router,
  cfg: Partial<ApiConfig> = {},
  options: { mcpHandler?: McpHandler; logger?: Logger; stderr?: CaptureStream } = {},
): ApiCore {
  return new ApiCore(registry, router, options.mcpHandler, options.logger ?? discardLogger(), { host: '127.0.0.1', port: 0, ...cfg }, options.stderr ?? new CaptureStream());
}

/** fetch with the response body read as text. */
export async function request(
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; headers: Headers; body: string }> {
  const resp = await fetch(url, { method: init.method ?? 'GET', headers: init.headers, body: init.body, redirect: 'manual' });
  return { status: resp.status, headers: resp.headers, body: await resp.text() };
}
