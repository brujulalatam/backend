import type { IncomingMessage, ServerResponse } from 'node:http';
import { Controller, Get, Req, Res } from '@nestjs/common';
import { ApiCore } from '@/api/api-core';
import { writeJson } from '@/common/go-json';
import { metricsRegistry } from '@/metrics/metrics';

@Controller()
export class AdminController {
  constructor(private readonly core: ApiCore) {}

  @Get('/v1/admin/pools')
  pools(@Req() _req: IncomingMessage, @Res() res: ServerResponse): void {
    const status = this.core.router.getWarmPoolStatus();
    if (status === undefined) {
      writeJson(res, 200, { message: 'warm pool manager not enabled', pools: [] });
      return;
    }
    writeJson(res, 200, { pools: status });
  }

  /** Prometheus exposition (Go: promhttp.Handler()). */
  @Get('/metrics')
  async metrics(@Req() _req: IncomingMessage, @Res() res: ServerResponse): Promise<void> {
    const body = await metricsRegistry.metrics();
    res.setHeader('Content-Type', metricsRegistry.contentType);
    res.statusCode = 200;
    res.end(body);
  }
}
