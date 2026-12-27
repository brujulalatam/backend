import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deriveSessionKeys, hashToken, randomToken } from '@/auth/crypto';
import { type RedeemOutcome, SessionsStore } from '@/auth/sessions.store';
import { TEST_DATABASE_URL, type TestDatabase, testDatabase } from '@test/db';

const user = { id: 7, login: 'ana', name: 'Ana', avatarUrl: 'https://avatars.githubusercontent.com/u/7' };
const keys = deriveSessionKeys('session-secret-0123456789');

describe.skipIf(!TEST_DATABASE_URL)('sessions (Postgres)', () => {
  let db: TestDatabase;

  beforeAll(async () => {
    db = await testDatabase();
  });
  afterAll(async () => db?.close());

  const nonce = randomToken(32);
  const redeemed = (outcome: RedeemOutcome) => {
    if (outcome.status !== 'redeemed') throw new Error(`expected a redeemed ticket, got ${outcome.status}`);
    return outcome;
  };

  it('trades a ticket once for a token stored only as a hash', async () => {
    const sessions = new SessionsStore(db.pool);
    const ticket = await sessions.create(user, 'ghu_secret_token', 3600, keys, hashToken(nonce));
    const first = redeemed(await sessions.redeem(ticket, nonce));
    expect(first.user).toEqual(user);
    expect(await sessions.redeem(ticket, nonce)).toEqual({ status: 'unknown' });
    const row = (await db.pool.query<{ token_hash: string; github_token_enc: string }>('SELECT token_hash, github_token_enc FROM code_review_sessions')).rows[0]!;
    expect(row.token_hash).not.toBe(first.token);
    expect(row.token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.github_token_enc).not.toContain('ghu_secret_token');
    const ticketRow = (await db.pool.query<{ ticket_hash: string; nonce_hash: string }>('SELECT ticket_hash, nonce_hash FROM code_review_tickets')).rows[0]!;
    expect(ticketRow.ticket_hash).not.toBe(ticket);
    expect(ticketRow.nonce_hash).toBe(hashToken(nonce));

    const session = await sessions.authenticate(first.token, keys);
    expect(session).toMatchObject({ user, githubToken: 'ghu_secret_token' });
    expect(await sessions.authenticate('wrong', keys)).toBeNull();
    expect(await sessions.authenticate(first.token, deriveSessionKeys('other secret'))).toBeNull();
    await sessions.revoke(session!.sessionId);
    expect(await sessions.authenticate(first.token, keys)).toBeNull();
  });

  it('only redeems a ticket in the browser that started sign-in', async () => {
    const sessions = new SessionsStore(db.pool);
    // The attacker starts sign-in with their own account and sends the victim the ticket.
    const ticket = await sessions.create({ ...user, login: 'mallory' }, 'ghu_attacker', 3600, keys, hashToken(nonce));
    expect(await sessions.redeem(ticket, randomToken(32))).toEqual({ status: 'wrong-nonce' });
    // Used up: not even the right nonce brings it back, and its session is revoked.
    expect(await sessions.redeem(ticket, nonce)).toEqual({ status: 'unknown' });
    const revoked = await db.pool.query<{ revoked_at: Date | null; token_hash: string | null }>(
      `SELECT revoked_at, token_hash FROM code_review_sessions WHERE login = 'mallory'`,
    );
    expect(revoked.rows[0]?.revoked_at).not.toBeNull();
    expect(revoked.rows[0]?.token_hash).toBeNull();
  });

  it('refuses an expired ticket and an expired session', async () => {
    const sessions = new SessionsStore(db.pool);
    const ticket = await sessions.create(user, 'ghu_a', 3600, keys, hashToken(nonce));
    await db.pool.query(`UPDATE code_review_tickets SET expires_at = now() - interval '1 second'`);
    expect(await sessions.redeem(ticket, nonce)).toEqual({ status: 'unknown' });
    const second = await sessions.create(user, 'ghu_b', 3600, keys, hashToken(nonce));
    const live = redeemed(await sessions.redeem(second, nonce));
    await db.pool.query(`UPDATE code_review_sessions SET expires_at = now() - interval '1 second'`);
    expect(await sessions.authenticate(live.token, keys)).toBeNull();
  });

  it('redeems a ticket once even when the dashboard races itself', async () => {
    const sessions = new SessionsStore(db.pool);
    const ticket = await sessions.create(user, 'ghu_c', 3600, keys, hashToken(nonce));
    const results = await Promise.all([sessions.redeem(ticket, nonce), sessions.redeem(ticket, nonce), sessions.redeem(ticket, nonce)]);
    expect(results.filter((result) => result.status === 'redeemed')).toHaveLength(1);
  });
});
