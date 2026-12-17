// Ports agent/tests/test_nonce_atomicity.py: `claimNonce` is a single atomic
// INSERT ... ON CONFLICT DO NOTHING that returns true only if the row was
// inserted, so exactly one writer wins.
//
// The Python race ran 50 threads on SQLite. pg-mem executes queries one at a
// time, so the pg-mem race only proves the claim logic; the same race also
// runs on a real PostgreSQL pool (several connections) when
// MARKETPLACE_TEST_PG_URL is set.
import type { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { TaskStore } from '@/marketplace/store/task-store';
import { memPool } from '@test/marketplace/support/db';
import { isolatedPgPool, TEST_PG_URL } from '@test/marketplace/store/store-helpers';

function raceSuite(label: string, makeStore: () => TaskStore, prefix: () => string) {
  describe(`TestClaimNonceConcurrent (${label})`, () => {
    it('test_concurrent_claims_exactly_one_wins', async () => {
      const store = makeStore();
      const nonce = `${prefix()}race-nonce`;
      const results = await Promise.all(Array.from({ length: 50 }, () => store.claimNonce(nonce)));

      const winners = results.filter((r) => r).length;
      const losers = results.filter((r) => !r).length;
      expect(
        winners,
        `Exactly one claim must win the race. Got ${winners} winners. All-claims-pass = TOCTOU race is back.`,
      ).toBe(1);
      expect(losers).toBe(49);
    });

    it('test_concurrent_claims_different_nonces_all_pass', async () => {
      const store = makeStore();
      const results = await Promise.all(
        Array.from({ length: 50 }, (_, i) => store.claimNonce(`${prefix()}nonce-${i}`)),
      );

      expect(results.every(Boolean), 'All distinct-nonce claims should succeed').toBe(true);
      expect(results).toHaveLength(50);
    });
  });
}

describe('pg-mem', () => {
  let store: TaskStore;
  beforeEach(() => {
    store = new TaskStore(memPool());
  });

  describe('TestClaimNonceBasic', () => {
    it('test_first_claim_succeeds', async () => {
      expect(await store.claimNonce('nonce-a')).toBe(true);
    });

    it('test_second_claim_same_nonce_fails', async () => {
      expect(await store.claimNonce('nonce-a')).toBe(true);
      expect(await store.claimNonce('nonce-a')).toBe(false);
    });

    it('test_different_nonces_independent', async () => {
      expect(await store.claimNonce('nonce-a')).toBe(true);
      expect(await store.claimNonce('nonce-b')).toBe(true);
      expect(await store.claimNonce('nonce-a')).toBe(false);
      expect(await store.claimNonce('nonce-b')).toBe(false);
    });
  });

  raceSuite('pg-mem', () => store, () => '');

  describe('TestBackCompat', () => {
    // Deprecated checkNonce / recordNonce kept as shims for un-migrated callers.
    it('test_check_nonce_still_works', async () => {
      expect(await store.checkNonce('x')).toBe(true);
      await store.recordNonce('x');
      expect(await store.checkNonce('x')).toBe(false);
    });

    it('test_record_nonce_still_works', async () => {
      await store.recordNonce('y');
      expect(await store.checkNonce('y')).toBe(false);
    });
  });
});

describe.skipIf(!TEST_PG_URL)('real PostgreSQL', () => {
  let pool: Pool;
  let drop: () => Promise<void>;
  let counter = 0;
  const run = `${Date.now().toString(36)}${Math.random().toString(16).slice(2, 6)}`;

  beforeAll(async () => {
    ({ pool, drop } = await isolatedPgPool(TEST_PG_URL));
  });

  afterAll(async () => {
    await drop?.();
  });

  raceSuite(
    'real PostgreSQL',
    () => new TaskStore(pool),
    () => `${run}-${++counter}-`,
  );
});
