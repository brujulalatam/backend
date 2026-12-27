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
  const client = await pool.connect();
  return applyPending(client, sets).finally(async () => {
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]).catch(() => undefined);
    client.release();
  });
}

async function applyPending(client: PoolClient, sets: MigrationSet[]): Promise<string[]> {
  const applied: string[] = [];
  await client.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);
  await client.query(
    `CREATE TABLE IF NOT EXISTS schema_migrations (
       module TEXT NOT NULL,
       name TEXT NOT NULL,
       applied_at TIMESTAMPTZ NOT NULL DEFAULT now(),
       PRIMARY KEY (module, name)
     )`,
  );
  for (const { module, migrations } of sets) {
    const done = await appliedNames(client, module);
    const pending = [...migrations].sort((a, b) => a.name.localeCompare(b.name)).filter((migration) => !done.has(migration.name));
    for (const migration of pending) {
      await apply(client, module, migration);
      applied.push(`${module}/${migration.name}`);
    }
  }
  return applied;
}

async function apply(client: PoolClient, module: string, { name, sql }: Migration): Promise<void> {
  const run = async () => {
    await client.query('BEGIN');
    await client.query(sql);
    await client.query('INSERT INTO schema_migrations (module, name) VALUES ($1, $2)', [module, name]);
    await client.query('COMMIT');
  };
  await run().catch(async (error: Error) => {
    await client.query('ROLLBACK');
    throw new Error(`Migration ${module}/${name} failed: ${error.message}`, { cause: error });
  });
}

async function appliedNames(client: PoolClient, module: string): Promise<Set<string>> {
  const result = await client.query<{ name: string }>('SELECT name FROM schema_migrations WHERE module = $1', [module]);
  return new Set(result.rows.map((row) => row.name));
}
