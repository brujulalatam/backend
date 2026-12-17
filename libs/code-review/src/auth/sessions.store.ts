import { Inject, Injectable } from '@nestjs/common';
import { PG_POOL } from '@brujula/database';
import type { Pool } from 'pg';
import { type SessionKeys, decrypt, encrypt, hashToken, randomToken, safeEqual } from '@/auth/crypto';
import type { WebUser } from '@/types';

/** Sessions last as long as the GitHub token, and never more than this (Lyzard's limit). */
export const MAX_SESSION_SECONDS = 8 * 60 * 60;
/** A sign-in ticket is good once, for this long. */
export const TICKET_SECONDS = 60;

/** A signed-in dashboard user, as the session guard hands it to the routes. */
export interface SessionContext {
  sessionId: string;
  user: WebUser;
  /** The user's GitHub token (user-to-server), decrypted for this request only. */
  githubToken: string;
}

export interface RedeemedTicket {
  token: string;
  expiresAt: string;
  user: WebUser;
}

/**
 * `redeemed`, or why not: `unknown` (no such ticket, already used or expired) or `wrong-nonce` (the
 * ticket exists but was not started by this browser; it is used up and its session revoked).
 */
export type RedeemOutcome = ({ status: 'redeemed' } & RedeemedTicket) | { status: 'unknown' } | { status: 'wrong-nonce' };

/** Session length for a GitHub token that expires in `expiresIn` seconds (null: GitHub did not say). */
export function sessionSeconds(expiresIn: number | null): number {
  return Math.min(MAX_SESSION_SECONDS, Math.max(60, (expiresIn ?? MAX_SESSION_SECONDS) - 60));
}

/**
 * Dashboard sessions in Postgres. The GitHub token is encrypted with AES-256-GCM; the dashboard's bearer
 * token and the one-time sign-in ticket are stored only as SHA-256 hashes.
 */
@Injectable()
export class SessionsStore {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  /**
   * Stores a new session and returns the one-time ticket the dashboard redeems for its token. The ticket
   * only works with the nonce whose SHA-256 is `nonceHash` (the browser that started sign-in has it).
   */
  async create(user: WebUser, githubToken: string, ttlSeconds: number, keys: SessionKeys, nonceHash: string): Promise<string> {
    const id = randomToken(16);
    const ticket = randomToken(32);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO code_review_sessions (id, user_id, login, user_json, github_token_enc, expires_at)
         VALUES ($1, $2, $3, $4::jsonb, $5, now() + make_interval(secs => $6))`,
        [id, user.id, user.login, JSON.stringify(user), encrypt(githubToken, keys.tokens), ttlSeconds],
      );
      await client.query(
        `INSERT INTO code_review_tickets (ticket_hash, session_id, nonce_hash, expires_at) VALUES ($1, $2, $3, now() + make_interval(secs => $4))`,
        [hashToken(ticket), id, nonceHash, TICKET_SECONDS],
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    return ticket;
  }

  /**
   * Trades a ticket for the session's bearer token. A ticket works once, and only with the nonce of the
   * browser that started sign-in: a ticket sent with another nonce is used up and its session revoked,
   * so a sign-in link an attacker started for their own account cannot sign a victim in.
   */
  async redeem(ticket: string, nonce: string): Promise<RedeemOutcome> {
    const used = await this.pool.query<{ session_id: string; nonce_hash: string }>(
      `UPDATE code_review_tickets SET used_at = now()
       WHERE ticket_hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING session_id, nonce_hash`,
      [hashToken(ticket)],
    );
    const row = used.rows[0];
    if (!row) return { status: 'unknown' };
    if (!safeEqual(row.nonce_hash, hashToken(nonce))) {
      await this.revoke(row.session_id);
      return { status: 'wrong-nonce' };
    }
    const token = randomToken(32);
    const session = await this.pool.query<{ user_json: WebUser; expires_at: Date }>(
      `UPDATE code_review_sessions SET token_hash = $2
       WHERE id = $1 AND token_hash IS NULL AND revoked_at IS NULL AND expires_at > now()
       RETURNING user_json, expires_at`,
      [row.session_id, hashToken(token)],
    );
    const live = session.rows[0];
    return live ? { status: 'redeemed', token, expiresAt: live.expires_at.toISOString(), user: live.user_json } : { status: 'unknown' };
  }

  /** The live session of a bearer token, or null. */
  async authenticate(token: string, keys: SessionKeys): Promise<SessionContext | null> {
    const result = await this.pool.query<{ id: string; user_json: WebUser; github_token_enc: string }>(
      `SELECT id, user_json, github_token_enc FROM code_review_sessions
       WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now()`,
      [hashToken(token)],
    );
    const row = result.rows[0];
    if (!row) return null;
    const githubToken = decrypt(row.github_token_enc, keys.tokens);
    // Encrypted with another key (CODE_REVIEW_SESSION_SECRET changed): the session is unusable.
    if (githubToken === null) return null;
    return { sessionId: row.id, user: row.user_json, githubToken };
  }

  async revoke(sessionId: string): Promise<void> {
    await this.pool.query('UPDATE code_review_sessions SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL', [sessionId]);
  }

  async prune(): Promise<void> {
    await this.pool.query(`DELETE FROM code_review_sessions WHERE expires_at < now() - interval '1 day' OR revoked_at < now() - interval '1 day'`);
    await this.pool.query(`DELETE FROM code_review_tickets WHERE expires_at < now() - interval '1 hour'`);
  }
}
