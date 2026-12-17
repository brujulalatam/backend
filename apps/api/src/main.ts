import { NestFactory } from '@nestjs/core';
import { codeReviewMigrations } from '@brujula/code-review';
import { PG_POOL, runMigrations } from '@brujula/database';
import type { Pool } from 'pg';
import { AppModule } from '@/app.module';
import { loadApiConfig } from '@/config';
import { marketplaceMigrations } from '@/marketplace/migrations';

async function bootstrap(): Promise<void> {
  const config = loadApiConfig();
  // rawBody: GitHub webhook signatures are computed over the exact bytes received.
  const app = await NestFactory.create(AppModule.forRoot(config), { rawBody: true });
  app.enableCors({ origin: config.allowedOrigins, credentials: true });
  app.enableShutdownHooks();
  await runMigrations(app.get<Pool>(PG_POOL), [marketplaceMigrations, codeReviewMigrations]);
  await app.listen(config.port);
}

void bootstrap();
