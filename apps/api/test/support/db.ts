import { DataType, newDb } from 'pg-mem';
import type { Pool } from 'pg';
import { marketplaceSchemaStatements } from '@/marketplace/migrations';

/**
 * An in-memory Postgres (pg-mem) with the marketplace schema applied, as a
 * `pg.Pool`. Stands in for the database in unit and route tests; the real
 * Postgres checks live in `migrations.pg.test.ts`.
 */
export function memPool(): Pool {
  // Without the coverage check: a second `CREATE TABLE IF NOT EXISTS` is a syntax it reports as not read.
  const db = newDb({ autoCreateForeignKeyIndices: true, noAstCoverageCheck: true });
  // Built-ins pg-mem lacks and the store's SQL uses.
  db.public.registerFunction({
    name: 'length',
    args: [DataType.text],
    returns: DataType.integer,
    implementation: (value: string | null) => (value === null ? null : Array.from(value).length),
  });
  for (const statement of marketplaceSchemaStatements()) db.public.none(statement);
  const adapter = db.adapters.createPg() as { Pool: new () => Pool };
  return new adapter.Pool();
}
