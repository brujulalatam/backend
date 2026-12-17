import type { IncomingMessage, ServerResponse } from 'node:http';
import { Controller, Get, Param, Post, Req, Res } from '@nestjs/common';
import { ApiCore } from '@/api/api-core';
import { queryParam, readBody, readJsonBody, requestContext } from '@/api/http';
import { rfc3339 } from '@/a2a/types';
import { decodeFirstJson, goField, goIntField, goStringField, goStruct, writeError, writeJson } from '@/common/go-json';
import { correlationFromContext } from '@/correlation/correlation';
import { JsonRpcError } from '@/jsonrpc/jsonrpc';
import { manifestSlug, parseManifest, validateForPublish, type PodSpec, type ToolDef } from '@/registry/manifest';
import { unixNano } from '@/runtime/runtime';

/** ExecuteResponse in Go field order: result, error (both omitempty), durationMs, requestId. */
function executeResponse(result: unknown, error: string, durationMs: number, requestId: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (result !== undefined) out.result = result;
  if (error !== '') out.error = error;
  out.durationMs = durationMs;
  out.requestId = requestId;
  return out;
}

function errorMessage(err: unknown): string {
  return err instanceof JsonRpcError ? err.message : (err as Error).message;
}

/** ToolResponse in Go field order (version and inputSchema omitempty). */
function toolResponse(namespace: string, name: string, slug: string, description: string, version: string, inputSchema: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = { namespace, name, slug, description };
  if (version !== '') out.version = version;
  if (inputSchema !== undefined && inputSchema !== null) out.inputSchema = inputSchema;
  return out;
}

@Controller()
export class ToolsController {
  constructor(private readonly core: ApiCore) {}

  /** Tries each [lookup name, reported slug] pair in order, as the Go handlers do. */
  private resolve(attempts: [string, string][]): { spec: PodSpec; tool: ToolDef; toolName: string } | undefined {
    for (const [lookup, slug] of attempts) {
      try {
        const { spec, tool } = this.core.registry.resolveTool(lookup);
        return { spec, tool, toolName: slug };
      } catch {
        // Try the next form.
      }
    }
    return undefined;
  }

  @Get('/v1/tools')
  list(@Req() req: IncomingMessage, @Res() res: ServerResponse): void {
    const query = queryParam(req, 'q').toLowerCase();
    const namespace = queryParam(req, 'namespace');
    const tools: Record<string, unknown>[] = [];
    for (const tool of this.core.registry.allTools()) {
      if (query !== '' && !tool.name.toLowerCase().includes(query) && !(tool.description ?? '').toLowerCase().includes(query)) continue;
      if (namespace !== '') {
        const slash = tool.name.indexOf('/');
        if (slash < 0 || tool.name.slice(0, slash) !== namespace) continue;
      }
      let ns = '';
      let name = tool.name;
      let slug = tool.name;
      const slash = tool.name.indexOf('/');
      const dot = tool.name.indexOf('.');
      if (slash >= 0) {
        ns = tool.name.slice(0, slash);
        name = tool.name.slice(slash + 1);
        slug = `${ns}/${name}`;
      } else if (dot >= 0) {
        ns = tool.name.slice(0, dot);
        name = tool.name.slice(dot + 1);
        slug = `${ns}/${name}`;
      }
      tools.push(toolResponse(ns, name, slug, tool.description ?? '', '', tool.inputSchema));
    }
    writeJson(res, 200, { tools, totalCount: tools.length });
  }

  @Post('/v1/tools')
  async publish(@Req() req: IncomingMessage, @Res() res: ServerResponse): Promise<void> {
    let manifestText: string;
    try {
      const body = goStruct(await readJsonBody(req), 'api.PublishToolRequest');
      manifestText = goStringField(body, 'manifest', 'PublishToolRequest');
    } catch (err) {
      writeError(res, 400, 'invalid request: ' + (err as Error).message);
      return;
    }
    if (manifestText === '') {
      writeError(res, 400, 'manifest is required');
      return;
    }
    let manifest;
    try {
      manifest = parseManifest(manifestText);
    } catch (err) {
      writeError(res, 400, 'invalid manifest: ' + (err as Error).message);
      return;
    }
    const errs = validateForPublish(manifest);
    if (errs.length > 0) {
      writeJson(res, 400, { details: errs, error: 'validation failed' });
      return;
    }
    writeJson(res, 201, { message: 'tool published successfully', slug: manifestSlug(manifest), version: manifest.metadata.version ?? '' });
  }

  @Get('/v1/tools/:namespace/:name')
  get(@Param('namespace') namespace: string, @Param('name') name: string, @Res() res: ServerResponse): void {
    if (!namespace || !name) {
      writeError(res, 400, 'namespace and name are required');
      return;
    }
    const found = this.resolve([
      [`${namespace}/${name}`, `${namespace}/${name}`],
      [`${namespace}.${name}`, `${namespace}.${name}`],
      // The Go handler keeps the dotted name as the slug when only the bare name resolves.
      [name, `${namespace}.${name}`],
    ]);
    if (!found) {
      writeError(res, 404, `tool not found: ${namespace}/${name}`);
      return;
    }
    writeJson(res, 200, toolResponse(namespace, found.tool.name, found.toolName, found.tool.description, found.tool.contract?.version ?? '', found.tool.inputSchema));
  }

  @Get('/v1/tools/:namespace/:name/versions')
  versions(@Param('namespace') namespace: string, @Param('name') name: string, @Res() res: ServerResponse): void {
    if (!namespace || !name) {
      writeError(res, 400, 'namespace and name are required');
      return;
    }
    const found = this.resolve([
      [`${namespace}/${name}`, `${namespace}/${name}`],
      [`${namespace}.${name}`, `${namespace}.${name}`],
    ]);
    if (!found) {
      writeError(res, 404, `tool not found: ${namespace}/${name}`);
      return;
    }
    const version = found.tool.contract?.version ? found.tool.contract.version : 'latest';
    writeJson(res, 200, { tool: found.toolName, versions: [{ published: rfc3339(), version }] });
  }

  @Post('/v1/execute')
  async execute(@Req() req: IncomingMessage, @Res() res: ServerResponse): Promise<void> {
    let tool: string;
    let args: unknown;
    let timeoutSec: number;
    try {
      const body = goStruct(await readJsonBody(req), 'api.ExecuteRequest');
      tool = goStringField(body, 'tool', 'ExecuteRequest');
      args = goField(body, 'arguments');
      timeoutSec = goIntField(body, 'timeout', 'ExecuteRequest');
    } catch (err) {
      writeError(res, 400, 'invalid request: ' + (err as Error).message);
      return;
    }
    if (tool === '') {
      writeError(res, 400, 'tool is required');
      return;
    }
    let timeoutMs = 120_000;
    if (timeoutSec > 0 && timeoutSec <= 600) timeoutMs = timeoutSec * 1000;
    const reqCtx = requestContext(req);
    const [ctx, cancel] = reqCtx.withTimeout(timeoutMs);
    const start = performance.now();
    let requestId = correlationFromContext(reqCtx);
    if (requestId === '') requestId = `req_${unixNano()}`;
    try {
      let result: unknown;
      let error: unknown;
      try {
        result = await this.core.router.callTool(ctx, tool, args);
      } catch (err) {
        error = err;
      }
      if (error !== undefined && tool.includes('/')) {
        error = undefined;
        try {
          result = await this.core.router.callTool(ctx, tool.replace('/', '.'), args);
        } catch (err) {
          error = err;
        }
      }
      const duration = Math.trunc(performance.now() - start);
      if (error !== undefined) writeJson(res, 200, executeResponse(undefined, errorMessage(error), duration, requestId));
      else writeJson(res, 200, executeResponse(result, '', duration, requestId));
    } finally {
      cancel();
    }
  }

  @Post('/v1/tools/:namespace/:name/call')
  async call(@Param('namespace') namespace: string, @Param('name') name: string, @Req() req: IncomingMessage, @Res() res: ServerResponse): Promise<void> {
    if (!namespace || !name) {
      writeError(res, 400, 'namespace and name are required');
      return;
    }
    let args: unknown;
    try {
      args = decodeFirstJson((await readBody(req)).toString('utf8'));
    } catch {
      args = {};
    }
    const [ctx, cancel] = requestContext(req).withTimeout(30_000);
    try {
      let start = performance.now();
      let result: unknown;
      let error: unknown;
      try {
        result = await this.core.router.callTool(ctx, `${namespace}/${name}`, args);
      } catch (err) {
        error = err;
      }
      if (error !== undefined) {
        error = undefined;
        start = performance.now();
        try {
          result = await this.core.router.callTool(ctx, `${namespace}.${name}`, args);
        } catch (err) {
          error = err;
        }
      }
      const duration = Math.trunc(performance.now() - start);
      const requestId = `req_${unixNano()}`;
      if (error !== undefined) writeJson(res, 200, executeResponse(undefined, errorMessage(error), duration, requestId));
      else writeJson(res, 200, executeResponse(result, '', duration, requestId));
    } finally {
      cancel();
    }
  }
}
