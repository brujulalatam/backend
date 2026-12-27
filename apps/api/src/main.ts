import { codeReviewMigrations } from '@brujula/code-review';
import { PG_POOL, runMigrations } from '@brujula/database';
import { setUpApi } from '@brujula/http';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { Pool } from 'pg';
import { AppModule } from '@/app.module';
import { loadApiConfig } from '@/config';
import { marketplaceMigrations } from '@/marketplace/migrations';
import { operationsMigrations } from '@/modules/operations/operations.migrations';

async function bootstrap(): Promise<void> {
  const config = loadApiConfig();
  // rawBody: GitHub webhook signatures are computed over the exact bytes received.
  const app = await NestFactory.create<NestExpressApplication>(AppModule.forRoot(config), { rawBody: true });
  setUpApi(app);
  app.enableShutdownHooks();
  await runMigrations(app.get<Pool>(PG_POOL), [marketplaceMigrations, codeReviewMigrations, operationsMigrations]);
  await app.listen(config.port);
}

void bootstrap();
