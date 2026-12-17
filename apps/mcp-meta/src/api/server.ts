import type { Server } from 'node:http';
import { NestFactory } from '@nestjs/core';
import { ExpressAdapter, type NestExpressApplication } from '@nestjs/platform-express';
import express from 'express';
import type { ApiCore } from '@/api/api-core';
import { GoChainMiddleware } from '@/api/go-chain.middleware';
import { GoMuxFilter } from '@/api/go-mux.filter';
import { AppModule } from '@/app.module';

/** Builds the Nest application configured to behave like the Go net/http server. */
export async function createApiApp(core: ApiCore): Promise<NestExpressApplication> {
  // Go's ServeMux is case-sensitive and does not fold a trailing slash; Express does both by default. The settings must
  // be in place before the adapter touches the router, which it does in its constructor.
  const instance = express();
  instance.set('case sensitive routing', true);
  instance.set('strict routing', true);
  instance.disable('x-powered-by');
  instance.disable('etag');
  const app = await NestFactory.create<NestExpressApplication>(AppModule.forRoot(core), new ExpressAdapter(instance), {
    bodyParser: false,
    logger: false,
    abortOnError: false,
  });
  const chain = app.get(GoChainMiddleware);
  app.use((req: Parameters<GoChainMiddleware['use']>[0], res: Parameters<GoChainMiddleware['use']>[1], next: (err?: unknown) => void) => chain.use(req, res, next));
  app.useGlobalFilters(new GoMuxFilter(core.logger));
  await app.init();
  return app;
}

/** The HTTP server for the "api" transport (Go: api.Server). */
export class ApiServer {
  private app?: NestExpressApplication;

  constructor(private readonly core: ApiCore) {}

  addr(): string {
    return `${this.core.host}:${this.core.port}`;
  }

  /** Listens on host:port; rejects with "server error: ..." when the socket cannot be bound. */
  async start(): Promise<Server> {
    this.core.logger.info('starting API server', { addr: this.addr() });
    const app = await createApiApp(this.core);
    this.app = app;
    const server = app.getHttpServer() as Server;
    server.headersTimeout = 10_000;
    server.requestTimeout = 0;
    server.keepAliveTimeout = 120_000;
    await new Promise<void>((resolve, reject) => {
      const onError = (err: NodeJS.ErrnoException) => {
        reject(new Error(`server error: listen tcp ${this.addr()}: ${err.code === 'EADDRINUSE' ? 'bind: address already in use' : err.message}`));
      };
      server.once('error', onError);
      server.listen(this.core.port, this.core.host, () => {
        server.off('error', onError);
        resolve();
      });
    });
    return server;
  }

  /** Stops accepting connections and waits up to timeoutMs for open requests, like http.Server.Shutdown. */
  async shutdown(timeoutMs = 5_000): Promise<void> {
    this.core.logger.info('shutting down API server');
    const app = this.app;
    if (!app) return;
    const server = app.getHttpServer() as Server;
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeIdleConnections();
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([closed, new Promise<void>((resolve) => (timer = setTimeout(resolve, timeoutMs)))]);
    if (timer) clearTimeout(timer);
    server.closeAllConnections();
    await app.close();
    this.core.stop();
  }
}
