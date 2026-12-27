import { runMigrations } from '@brujula/database';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { KnowledgeGraph, RelationType } from '@/marketplace/hebbian/knowledge-graph';
import { GraphPersistence } from '@/marketplace/hebbian/persistence';
import { marketplaceMigrations } from '@/marketplace/migrations';
import { TaskRecords } from '@/marketplace/store/task-records';
import { TaskStore } from '@/marketplace/store/task-store';

/**
 * The migrations and the store's SQL against a real PostgreSQL. Skipped
 * unless a throwaway database is given:
 *
 * - `MARKETPLACE_TEST_PG_URL`: an empty database (fresh install).
 * - `MARKETPLACE_TEST_PG_PROD_URL`: a database loaded with the production
 *   schema dump (`pg_dump --schema-only` of the FastAPI service's database),
 *   to prove the API starts on the existing volume.
 *
 * Never point these at a database that matters: the tests write rows.
 */
const targets = [
  ['fresh database', process.env.MARKETPLACE_TEST_PG_URL],
  ['production schema', process.env.MARKETPLACE_TEST_PG_PROD_URL],
] as const;

/** The production schema (from the dump): column, type, default, nullable, in order. */
const EXPECTED: Record<string, [string, string, string | null, 'YES' | 'NO'][]> = {
  accounts: [
    ['wallet_address', 'text', null, 'NO'],
    ['display_name', 'text', "''::text", 'YES'],
    ['email', 'text', "''::text", 'YES'],
    ['role', 'text', "'client'::text", 'YES'],
    ['created_at', 'double precision', null, 'NO'],
    ['updated_at', 'double precision', null, 'NO'],
  ],
  mint_history: [
    ['public_key', 'text', null, 'NO'],
    ['last_mint_at', 'double precision', null, 'NO'],
  ],
  nonces: [
    ['nonce', 'text', null, 'NO'],
    ['seen_at', 'double precision', null, 'NO'],
  ],
  tasks: [
    ['task_id', 'text', null, 'NO'],
    ['wallet_address', 'text', "''::text", 'NO'],
    ['agent_handle', 'text', "''::text", 'YES'],
    ['task_text', 'text', "''::text", 'YES'],
    ['escrow_tx', 'text', "''::text", 'YES'],
    ['deadline_unix', 'bigint', '0', 'YES'],
    ['status', 'text', "'pending'::text", 'YES'],
    ['result_json', 'text', "''::text", 'YES'],
    ['created_at', 'double precision', null, 'NO'],
    ['settled', 'integer', '0', 'YES'],
    ['refunded', 'integer', '0', 'YES'],
    ['refund_attempted_at', 'double precision', '0', 'YES'],
    ['refund_attempts', 'integer', '0', 'YES'],
    ['refund_tx_hash', 'text', "''::text", 'YES'],
    ['refund_last_error', 'text', "''::text", 'YES'],
    ['refund_reason', 'text', "''::text", 'YES'],
    ['refund_hold', 'integer', '0', 'YES'],
    ['refund_hold_reason', 'text', "''::text", 'YES'],
  ],
};

const pools: pg.Pool[] = [];
afterAll(async () => {
  await Promise.all(pools.map((pool) => pool.end()));
});

for (const [label, url] of targets) {
  describe.skipIf(!url)(`marketplace schema on a real Postgres (${label})`, () => {
    const pool = new pg.Pool({ connectionString: url });
    pools.push(pool);
    const run = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    const hex = (seed: string) => seed.repeat(64).slice(0, 64);

    it('applies the migrations, twice, without errors', async () => {
      await runMigrations(pool, [marketplaceMigrations]);
      await runMigrations(pool, [marketplaceMigrations]);
      const applied = await pool.query(
        "SELECT name FROM schema_migrations WHERE module = 'marketplace' ORDER BY name",
      );
      expect(applied.rows.map((r: { name: string }) => r.name)).toEqual([
        '0001_initial_schema',
        '0002_escrow_v2',
        '0003_trustless_work',
      ]);
    });

    it('leaves exactly the production columns, keys and indexes', async () => {
      for (const [table, columns] of Object.entries(EXPECTED)) {
        const result = await pool.query(
          `SELECT column_name, data_type, column_default, is_nullable
             FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = $1
            ORDER BY ordinal_position`,
          [table],
        );
        const actual = result.rows.map((r: Record<string, string | null>) => [
          r.column_name,
          r.data_type,
          r.column_default,
          r.is_nullable,
        ]);
        expect(actual, table).toEqual(columns);
      }
      const keys = await pool.query(
        // Scoped to this schema: the store tests create their own schemas with the same tables in this database.
        `SELECT conname FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
           JOIN pg_namespace n ON n.oid = t.relnamespace
          WHERE n.nspname = current_schema() AND t.relname IN ('tasks','nonces','mint_history','accounts')
          ORDER BY conname`,
      );
      expect(keys.rows.map((r: { conname: string }) => r.conname)).toEqual([
        'accounts_pkey',
        'mint_history_pkey',
        'nonces_pkey',
        'tasks_pkey',
      ]);
      const indexes = await pool.query(
        `SELECT indexname, indexdef FROM pg_indexes
          WHERE schemaname = current_schema() AND tablename = 'tasks' ORDER BY indexname`,
      );
      expect(indexes.rows.map((r: { indexname: string }) => r.indexname)).toEqual([
        'idx_tasks_deadline',
        'idx_tasks_wallet',
        'tasks_pkey',
      ]);
    });

    it('reads a task row the service before this one wrote', async () => {
      const taskId = `py-${run}`;
      // What `_save_task` + `update_task` left behind: extras as json.dumps(...) text.
      await pool.query(
        `INSERT INTO tasks (task_id, wallet_address, agent_handle, task_text, escrow_tx,
                            deadline_unix, status, result_json, created_at)
         VALUES ($1, 'GPYWALLET', 'research-agent', 'Summarise X', $2, 1797540000, 'complete',
                 '{"task_id": "${taskId}", "agent_capabilities": ["research"], "balance_id": null, "result": {"final_response": "done", "called_tools": ["a2a"]}, "hebbian_reinforced": true}',
                 1797539700.123456)`,
        [taskId, hex('a')],
      );
      const records = new TaskRecords(new TaskStore(pool));
      const task = await records.load(taskId, 'GPYWALLET');
      expect(task).toMatchObject({
        task_id: taskId,
        wallet_address: 'GPYWALLET',
        agent_handle: 'research-agent',
        task: 'Summarise X',
        deadline_unix: 1797540000,
        status: 'complete',
        created_at: 1797539700.123456,
        settled: 0,
        refunded: 0,
        agent_capabilities: ['research'],
        result: { final_response: 'done', called_tools: ['a2a'] },
        hebbian_reinforced: true,
      });
      expect(await records.load(taskId, 'GOTHER')).toBeNull();
    });

    it('runs every store query', async () => {
      const store = new TaskStore(pool);
      const records = new TaskRecords(store);
      const past = Math.trunc(Date.now() / 1000) - 120;

      const expiredId = `exp-${run}`;
      await records.save(expiredId, {
        task_id: expiredId,
        wallet_address: 'GW',
        agent_handle: 'a',
        task: 't',
        escrow_tx: hex('b'),
        deadline_unix: past,
        status: 'pending',
        is_team: true,
      });
      await records.update(expiredId, { status: 'running', context_id: expiredId });
      expect(await records.load(expiredId)).toMatchObject({ status: 'running', context_id: expiredId, is_team: true });

      // The sweeper's selection, with a fractional "now" (a BIGINT column against a float).
      const expired = await store.listExpired(600);
      expect(expired.map((t) => t.task_id)).toContain(expiredId);
      await store.markRefundAttempted(expiredId);
      expect((await store.listExpired(600)).map((t) => t.task_id)).not.toContain(expiredId);
      expect((await store.listFinanciallyOpen()).map((t) => t.task_id)).toContain(expiredId);
      expect((await store.listWithEscrow({ limit: 100, offset: 0 })).items.map((t) => t.task_id)).toContain(expiredId);

      expect(await store.holdRefund(expiredId, 'manual review')).toBe(true);
      expect(await store.isRefundHeld(expiredId)).toBe(true);
      expect((await store.listRefundHolds()).map((t) => t.task_id)).toContain(expiredId);
      expect(await store.releaseRefundHold(expiredId, 'done')).toBe(true);
      expect(await store.isRefundHeld(expiredId)).toBe(false);

      await store.updateTask(expiredId, { refunded: true, refund_tx_hash: hex('c'), status: 'refunded' });
      expect(await store.getTask(expiredId)).toMatchObject({ refunded: 1, status: 'refunded' });
      await store.setWalletAddress(expiredId, 'GW2');
      expect(await store.getTask(expiredId, 'GW2')).not.toBeNull();

      const nonce = `nonce-${run}`;
      const claims = await Promise.all([1, 2, 3, 4, 5].map(() => store.claimNonce(nonce)));
      expect(claims.filter(Boolean)).toHaveLength(1);
      expect(await store.checkNonce(nonce)).toBe(false); // true means "never seen"
      await store.recordNonce(`${nonce}-b`);
      expect(await store.cleanupNonces(300)).toBeGreaterThanOrEqual(0);
      // Paid-call claims outlive the cleanup; challenge nonces do not.
      expect(await store.claimEscrowTask(`escrow-${run}`)).toBe(true);
      expect(await store.claimEscrowTask(`escrow-${run}`)).toBe(false);
      expect(await store.claimNonce(`x402-payment:tx-${run}`)).toBe(true);
      await store.cleanupNonces(-1);
      expect(await store.checkNonce(nonce)).toBe(true);
      expect(await store.checkNonce(`escrow-task:escrow-${run}`)).toBe(false);
      expect(await store.checkNonce(`x402-payment:tx-${run}`)).toBe(false);
      // A new task is insert-only.
      expect(await store.insertTask({ taskId: `insert-${run}`, walletAddress: 'GA' })).toBe(true);
      expect(await store.insertTask({ taskId: `insert-${run}`, walletAddress: 'GB' })).toBe(false);
      expect(await store.getTask(`insert-${run}`)).toMatchObject({ wallet_address: 'GA' });

      const wallet = `GACC${run}`;
      const first = await store.upsertAccount(wallet, 'Ana', 'ana@example.com');
      const second = await store.upsertAccount(wallet, 'Ana B', '');
      expect(second.created_at).toBe(first.created_at);
      expect(await store.getAccount(wallet)).toMatchObject({ display_name: 'Ana B', role: 'client' });

      await store.recordMint(wallet);
      expect(await store.lastMintAt(wallet)).toBeGreaterThan(past);

      const cleaned = await store.cleanup(86400);
      expect(cleaned.deleted).toBeGreaterThanOrEqual(0);
    });

    it('creates the Hebbian tables lazily and round-trips a graph', async () => {
      const persistence = new GraphPersistence(pool);
      await persistence.ensureTables();
      await persistence.ensureTables();
      const graph = new KnowledgeGraph();
      graph.addNode(`n1-${run}`, 'research', 'concept', { content: 'a node', importance: 0.7 });
      graph.addNode(`n2-${run}`, 'agent:research-agent', 'agent', { importance: 0.6 });
      graph.addEdge(`n1-${run}`, `n2-${run}`, RelationType.RELATED_TO, { weight: 0.4 });
      await persistence.saveGraph(graph);
      const loaded = await persistence.loadGraph();
      expect(loaded.nodes.get(`n1-${run}`)).toMatchObject({ label: 'research', content: 'a node', importance: 0.7 });
      expect(loaded.edges.some((e) => e.source_id === `n1-${run}` && Math.abs(e.weight - 0.4) < 1e-9)).toBe(true);
      await persistence.setMetadata('probe', run);
      expect(await persistence.getMetadata('probe')).toBe(run);
    });
  });
}
