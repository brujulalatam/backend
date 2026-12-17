import { describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { runMigrations } from '@/migrations';

/** A pool double that records SQL and remembers which migrations were applied. */
function fakePool(alreadyApplied: string[] = []) {
  const statements: string[] = [];
  const applied = new Set(alreadyApplied);
  const client = {
    query: async (sql: string, params?: unknown[]) => {
      statements.push(sql.trim().split('\n')[0] ?? '');
      if (sql.startsWith('SELECT name FROM schema_migrations')) {
        const module = String(params?.[0]);
        return { rows: [...applied].filter((key) => key.startsWith(`${module}/`)).map((key) => ({ name: key.split('/')[1] })) };
      }
      if (sql.startsWith('INSERT INTO schema_migrations')) applied.add(`${String(params?.[0])}/${String(params?.[1])}`);
      if (sql.includes('FAIL')) throw new Error('boom');
      return { rows: [] };
    },
    release: () => undefined,
  };
  return { pool: { connect: async () => client } as unknown as Pool, statements, applied };
}

describe('runMigrations', () => {
  it('applies pending migrations in name order and skips applied ones', async () => {
    const { pool, applied } = fakePool(['a/0001_init']);
    const result = await runMigrations(pool, [
      { module: 'a', migrations: [{ name: '0002_more', sql: 'SELECT 2' }, { name: '0001_init', sql: 'SELECT 1' }] },
      { module: 'b', migrations: [{ name: '0001_init', sql: 'SELECT 1' }] },
    ]);
    expect(result).toEqual(['a/0002_more', 'b/0001_init']);
    expect(applied.has('b/0001_init')).toBe(true);
  });

  it('rolls back and names the migration that failed', async () => {
    const { pool, statements } = fakePool();
    await expect(runMigrations(pool, [{ module: 'a', migrations: [{ name: '0001_bad', sql: 'FAIL' }] }])).rejects.toThrow(
      'Migration a/0001_bad failed: boom',
    );
    expect(statements).toContain('ROLLBACK');
  });
});
