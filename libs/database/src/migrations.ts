import type { Pool, PoolClient } from 'pg';

/** One forward-only SQL migration. Names sort lexically, so prefix them: `0001_init`. */
export interface Migration {
  name: string;
  sql: string;
}

/** The migrations a feature module owns. `module` namespaces them in `schema_migrations`. */
export interface MigrationSet {
  module: string;
  migrations: Migration[];
}

/** Arbitrary constant so only one process migrates at a time. */
const LOCK_KEY = 4_812_331;

/**
 * Applies every pending migration of every set, each in its own transaction, under a Postgres advisory
 * lock. A migration that was applied is never run again, even if its SQL changes: add a new one instead.
 */
export async function runMigrations(pool: Pool, sets: MigrationSet[]): Promise<string[]> {
  const applied: string[] = [];
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);
    await client.query(
      `CREATE TABLE IF NOT EXISTS schema_migrations (
         module TEXT NOT NULL,
         name TEXT NOT NULL,
         applied_at TIMESTAMPTZ NOT NULL DEFAULT now(),
         PRIMARY KEY (module, name)
       )`,
    );
    for (const set of sets) {
      const done = await appliedNames(client, set.module);
      const pending = [...set.migrations].sort((a, b) => a.name.localeCompare(b.name)).filter((m) => !done.has(m.name));
      for (const migration of pending) {
        await client.query('BEGIN');
        try {
          await client.query(migration.sql);
          await client.query('INSERT INTO schema_migrations (module, name) VALUES ($1, $2)', [set.module, migration.name]);
          await client.query('COMMIT');
          applied.push(`${set.module}/${migration.name}`);
        } catch (error) {
          await client.query('ROLLBACK');
          throw new Error(`Migration ${set.module}/${migration.name} failed: ${(error as Error).message}`, { cause: error });
        }
      }
    }
    return applied;
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]).catch(() => undefined);
    client.release();
  }
}

async function appliedNames(client: PoolClient, module: string): Promise<Set<string>> {
  const result = await client.query<{ name: string }>('SELECT name FROM schema_migrations WHERE module = $1', [module]);
  return new Set(result.rows.map((row) => row.name));
}
