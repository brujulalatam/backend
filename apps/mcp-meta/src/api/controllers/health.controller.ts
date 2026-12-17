import type { IncomingMessage, ServerResponse } from 'node:http';
import { Controller, Get, Req, Res } from '@nestjs/common';
import { ApiCore } from '@/api/api-core';
import { rfc3339 } from '@/a2a/types';
import { writeError, writeJson } from '@/common/go-json';

@Controller()
export class HealthController {
  constructor(private readonly core: ApiCore) {}

  @Get('/health')
  health(@Req() _req: IncomingMessage, @Res() res: ServerResponse): void {
    writeJson(res, 200, { status: 'ok', time: rfc3339() });
  }

  @Get('/ready')
  ready(@Req() _req: IncomingMessage, @Res() res: ServerResponse): void {
    const tools = this.core.registry.allTools();
    if (tools.length === 0) {
      writeError(res, 503, 'no tools loaded');
      return;
    }
    writeJson(res, 200, { status: 'ready', tool_count: tools.length });
  }
}
