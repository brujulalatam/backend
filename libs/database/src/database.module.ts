import { Global, Inject, Module, type DynamicModule, type OnApplicationShutdown } from '@nestjs/common';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { DRIZZLE, PG_POOL } from '@/tokens';

export interface DatabaseOptions {
  /** Postgres connection string, e.g. `postgres://user:pass@postgres:5432/brujula`. */
  url: string;
  /** Maximum pool size. Defaults to 10. */
  max?: number;
}

/** The shared Postgres pool and Drizzle database, available to every module once imported in the app. */
@Global()
@Module({})
export class DatabaseModule implements OnApplicationShutdown {
  constructor(@Inject(PG_POOL) private readonly pool: pg.Pool) {}

  static forRoot(options: DatabaseOptions): DynamicModule {
    return {
      module: DatabaseModule,
      providers: [
        { provide: PG_POOL, useFactory: () => new pg.Pool({ connectionString: options.url, max: options.max ?? 10 }) },
        { provide: DRIZZLE, inject: [PG_POOL], useFactory: (pool: pg.Pool) => drizzle(pool) },
      ],
      exports: [PG_POOL, DRIZZLE],
    };
  }

  async onApplicationShutdown(): Promise<void> {
    await this.pool.end();
  }
}
