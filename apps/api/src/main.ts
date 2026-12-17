import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { codeReviewMigrations } from '@brujula/code-review';
import { PG_POOL, runMigrations } from '@brujula/database';
import type { Pool } from 'pg';
import { AppModule } from '@/app.module';
import { loadApiConfig } from '@/config';
import { marketplaceMigrations } from '@/marketplace/migrations';

async function bootstrap(): Promise<void> {
  const config = loadApiConfig();
  // rawBody: GitHub webhook signatures are computed over the exact bytes received.
  const app = await NestFactory.create<NestExpressApplication>(AppModule.forRoot(config), { rawBody: true });
  // GitHub webhooks and project reports exceed the 100 KB default; 25 MB is GitHub's own payload cap.
  app.useBodyParser('json', { limit: '25mb' });
  app.useBodyParser('urlencoded', { limit: '25mb', extended: true });
  app.enableCors({
    origin: config.allowedOrigins,
    // As the FastAPI service had it: browsers send Bearer tokens, never cookies, to the API.
    credentials: false,
    methods: ['GET', 'POST', 'OPTIONS'],
    // The x402 headers the dashboard reads from marketplace responses.
    exposedHeaders: ['PAYMENT-REQUIRED', 'PAYMENT-RESPONSE'],
  });
  app.enableShutdownHooks();
  await runMigrations(app.get<Pool>(PG_POOL), [marketplaceMigrations, codeReviewMigrations]);
  await app.listen(config.port);
}

void bootstrap();
