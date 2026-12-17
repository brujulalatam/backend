import type { IncomingMessage, ServerResponse } from 'node:http';
import { Controller, Get, Post, Req, Res } from '@nestjs/common';
import { ApiCore } from '@/api/api-core';
import { queryParam, readJsonBody, requestContext } from '@/api/http';
import { writeError, writeJson } from '@/common/go-json';
import { parseRequest, responseToJSON, type Request } from '@/jsonrpc/jsonrpc';

@Controller()
export class McpController {
  constructor(private readonly core: ApiCore) {}

  /** Announces the POST endpoint and holds the stream open until the client leaves. */
  @Get('/v1/mcp')
  async sse(@Req() req: IncomingMessage, @Res() res: ServerResponse): Promise<void> {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.statusCode = 200;
    res.write(`event: endpoint\ndata: /v1/mcp?session=${queryParam(req, 'session')}\n\n`);
    await requestContext(req).whenDone();
    res.end();
  }

  @Post('/v1/mcp')
  async message(@Req() req: IncomingMessage, @Res() res: ServerResponse): Promise<void> {
    const handler = this.core.mcpHandler;
    if (!handler) {
      writeError(res, 503, 'MCP handler not configured');
      return;
    }
    let rpcReq: Request;
    try {
      rpcReq = parseRequest(await readJsonBody(req));
    } catch (err) {
      writeError(res, 400, 'invalid JSON-RPC request: ' + (err as Error).message);
      return;
    }
    let resp;
    try {
      resp = await handler.handle(requestContext(req), rpcReq);
    } catch (err) {
      writeError(res, 500, (err as Error).message);
      return;
    }
    if (!resp) {
      res.statusCode = 204;
      res.end();
      return;
    }
    writeJson(res, 200, responseToJSON(resp));
  }
}
