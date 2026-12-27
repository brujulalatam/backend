import type { Pool, PoolClient } from 'pg';

/** Runs `work` in one transaction: everything it wrote is kept, or nothing when it fails. */
export async function inTransaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  const commit = async (): Promise<T> => {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  };
  const undo = async (error: unknown): Promise<never> => {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  };
  return commit().catch(undo).finally(() => client.release());
}
