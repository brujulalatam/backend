import type { IncomingMessage, ServerResponse } from 'node:http';
import { Controller, Get, Param, Post, Req, Res } from '@nestjs/common';
import { agentCardToJSON } from '@/a2a/agent-index';
import { withTenantId } from '@/a2a/handler';
import { costByAgent, type CostReader, type TaskStore, type TenantReader } from '@/a2a/taskstore';
import { taskToJSON, type Task } from '@/a2a/types';
import { ApiCore } from '@/api/api-core';
import { getTenant } from '@/api/auth';
import { header, queryParam, readJsonBody, requestContext } from '@/api/http';
import { goField, goJsonKind, goMarshal, goStringField, goStruct, goTimeJSON, sortKeysDeep, writeError, writeJson } from '@/common/go-json';
import { parseId, responseToJSON, type JsonRpcId, type Request } from '@/jsonrpc/jsonrpc';

function writeSse(res: ServerResponse, event: string, data: string): void {
  res.write(`event: ${event}\ndata: ${data}\n\n`);
}

/** Go's Sscanf("%d"): an optional sign and leading digits; anything else is an error. */
export function scanInt(s: string): number | undefined {
  const m = /^\s*([+-]?\d+)/.exec(s);
  return m ? Number(m[1]) : undefined;
}

@Controller()
export class A2AController {
  constructor(private readonly core: ApiCore) {}

  @Get('/.well-known/agent-card.json')
  agentCard(@Req() req: IncomingMessage, @Res() res: ServerResponse): void {
    const index = this.core.agentIndex;
    if (!index || !index.hasAgents()) {
      writeError(res, 404, 'no agent pods configured');
      return;
    }
    const card = index.compositeCard(`http://${header(req, 'Host')}`);
    if (!card) {
      writeError(res, 404, 'no agent card available');
      return;
    }
    writeJson(res, 200, agentCardToJSON(card));
  }

  @Post('/a2a')
  async jsonrpc(@Req() req: IncomingMessage, @Res() res: ServerResponse): Promise<void> {
    const handler = this.core.a2aHandler;
    if (!handler) {
      writeError(res, 503, 'A2A not configured');
      return;
    }
    let method: string;
    let rawId: unknown;
    let params: unknown;
    try {
      const body = goStruct(await readJsonBody(req), 'struct { JSONRPC string "json:\\"jsonrpc\\""; ID json.RawMessage "json:\\"id\\""; Method string "json:\\"method\\""; Params json.RawMessage "json:\\"params,omitempty\\"" }');
      goStringField(body, 'jsonrpc', '');
      method = goStringField(body, 'method', '');
      rawId = goField(body, 'id');
      params = goField(body, 'params');
    } catch (err) {
      writeError(res, 400, 'invalid request: ' + (err as Error).message);
      return;
    }
    if (method === '') {
      writeError(res, 400, 'method is required');
      return;
    }
    let id: JsonRpcId = null;
    if (rawId !== undefined) {
      try {
        id = parseId(rawId);
      } catch {
        // The Go handler returns without writing anything.
        res.statusCode = 200;
        res.end();
        return;
      }
    }
    const rpcReq: Request = { jsonrpc: '2.0', id, method };
    if (params !== undefined) rpcReq.params = params;
    let ctx = requestContext(req);
    const tenant = getTenant(ctx);
    if (tenant) ctx = withTenantId(ctx, tenant.id);
    let resp;
    try {
      resp = await handler.handle(ctx, rpcReq);
    } catch (err) {
      writeError(res, 500, (err as Error).message);
      return;
    }
    writeJson(res, 200, responseToJSON(resp));
  }

  @Get('/v1/tasks')
  tasks(@Req() req: IncomingMessage, @Res() res: ServerResponse): void {
    const store = this.core.taskStore;
    if (!store) {
      writeError(res, 503, 'task store not configured');
      return;
    }
    const contextId = queryParam(req, 'contextId');
    const limitStr = queryParam(req, 'limit');
    let limit = 50;
    if (limitStr !== '') {
      const parsed = scanInt(limitStr);
      if (parsed === undefined) {
        // The Go handler returns without writing anything.
        res.statusCode = 200;
        res.end();
        return;
      }
      limit = parsed;
    }
    let tasks: Task[] | null;
    try {
      tasks = contextId !== '' ? store.listByContext(contextId) : store.listRecent(limit);
    } catch (err) {
      writeError(res, 500, (err as Error).message);
      return;
    }
    writeJson(res, 200, { count: tasks?.length ?? 0, tasks: tasks ? tasks.map(taskToJSON) : null });
  }

  @Get('/v1/cost/:contextID')
  cost(@Param('contextID') contextID: string, @Req() req: IncomingMessage, @Res() res: ServerResponse): void {
    if (!contextID) {
      writeError(res, 400, 'contextID is required');
      return;
    }
    const store = this.core.taskStore as (TaskStore & Partial<CostReader & TenantReader>) | undefined;
    if (!store || typeof store.getCost !== 'function') {
      writeError(res, 501, 'cost tracking not available');
      return;
    }
    if (typeof store.getContextTenant === 'function') {
      const tenant = getTenant(requestContext(req));
      const ownerID = store.getContextTenant(contextID);
      if (ownerID !== '' && (!tenant || tenant.id !== ownerID)) {
        writeError(res, 403, 'access denied: context belongs to another tenant');
        return;
      }
    }
    const ledger = store.getCost(contextID);
    if (!ledger) {
      writeJson(res, 200, { by_agent: {}, context_id: contextID, entries: [], total_stroops: 0, total_usdc: '0' });
      return;
    }
    writeJson(res, 200, {
      by_agent: sortKeysDeep(costByAgent(ledger)),
      context_id: ledger.context_id,
      entries: ledger.entries.map((e) => ({ tool: e.tool, pod: e.pod, cost_stroops: e.cost_stroops, timestamp: goTimeJSON(e.timestamp) })),
      total_stroops: ledger.total_stroops,
      total_usdc: (ledger.total_stroops / 10_000_000).toFixed(7),
    });
  }

  @Post('/a2a/stream')
  async stream(@Req() req: IncomingMessage, @Res() res: ServerResponse): Promise<void> {
    const handler = this.core.a2aHandler;
    if (!handler) {
      writeError(res, 503, 'A2A not configured');
      return;
    }
    let message: unknown;
    let metadata: Record<string, unknown> | null = null;
    let contextId: string;
    try {
      const body = goStruct(await readJsonBody(req), 'struct { Message json.RawMessage "json:\\"message\\""; Metadata map[string]interface {} "json:\\"metadata,omitempty\\""; ContextID string "json:\\"contextId,omitempty\\"" }');
      message = goField(body, 'message');
      const rawMetadata = goField(body, 'metadata');
      if (rawMetadata !== undefined && rawMetadata !== null) {
        if (typeof rawMetadata !== 'object' || Array.isArray(rawMetadata)) {
          throw new Error(`json: cannot unmarshal ${goJsonKind(rawMetadata)} into Go struct field .metadata of type map[string]interface {}`);
        }
        metadata = rawMetadata as Record<string, unknown>;
      }
      contextId = goStringField(body, 'contextId', '');
    } catch (err) {
      writeError(res, 400, 'invalid request: ' + (err as Error).message);
      return;
    }
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.statusCode = 200;
    writeSse(res, 'step', '{"step":"submitted","detail":"Task received"}');
    const rpcReq: Request = {
      jsonrpc: '2.0',
      id: 1,
      method: 'message/send',
      params: { contextId, message: message === undefined ? null : message, metadata },
    };
    writeSse(res, 'step', '{"step":"working","detail":"Processing..."}');
    const skillId = typeof metadata?.skillId === 'string' ? metadata.skillId : '';
    const ctx = requestContext(req);
    let cancelProgress: (() => void) | undefined;
    if (skillId === 'adr-debate') {
      cancelProgress = this.core.router.subscribePoolProgress('adr-moderator', (evt) => {
        if (!ctx.done()) writeSse(res, 'progress', goMarshal(evt));
      });
    }
    try {
      // Go passes r.Context() unchanged here: the streaming path attaches no tenant id.
      const outcome = await Promise.race([
        handler.handle(ctx, rpcReq).then(
          (resp) => ({ resp, err: undefined as Error | undefined }),
          (err: Error) => ({ resp: undefined, err }),
        ),
        ctx.whenDone().then(() => undefined),
      ]);
      if (!outcome) return;
      if (outcome.err) {
        writeSse(res, 'error', `{"error":"${outcome.err.message}"}`);
        return;
      }
      const resp = outcome.resp!;
      if (resp.error) {
        writeSse(res, 'error', goMarshal(responseToJSON(resp).error));
        return;
      }
      writeSse(res, 'step', '{"step":"complete","detail":"Done"}');
      writeSse(res, 'result', goMarshal(resp.result === undefined ? null : resp.result));
    } finally {
      cancelProgress?.();
      res.end();
    }
  }
}
