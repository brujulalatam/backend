import { randomBytes } from 'node:crypto';
import { runMigrations } from '@brujula/database';
import pg from 'pg';
import { codeReviewMigrations } from '@/migrations';

/**
 * Postgres tests run when `CODE_REVIEW_TEST_DATABASE_URL` points at a disposable database (each test
 * file gets its own schema, dropped afterwards); they are skipped otherwise.
 */
export const TEST_DATABASE_URL = process.env.CODE_REVIEW_TEST_DATABASE_URL ?? '';

export interface TestDatabase {
  pool: pg.Pool;
  close(): Promise<void>;
}

export async function testDatabase(): Promise<TestDatabase> {
  const schema = `cr_test_${randomBytes(4).toString('hex')}`;
  const admin = new pg.Pool({ connectionString: TEST_DATABASE_URL, max: 1 });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString: TEST_DATABASE_URL, options: `-c search_path=${schema}`, max: 10 });
  await runMigrations(pool, [codeReviewMigrations]);
  return {
    pool,
    async close() {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    },
  };
}
