import { Inject, Injectable } from '@nestjs/common';
import { PG_POOL } from '@brujula/database';
import type { Pool } from 'pg';
import { type SessionKeys, decrypt, encrypt } from '@/auth/crypto';
import { OAuthError, type TokenGrant, type WebGitHub } from '@/github/web-github';
import type { WebUser } from '@/types';

/** A token with less than this left is renewed first: the bot's job must not outlive it. */
const MIN_LEFT_MS = 10 * 60_000;

export interface UserToken {
  token: string;
  login: string;
}

interface GrantRow {
  login: string;
  token_enc: string;
  refresh_enc: string | null;
  expires_at: Date | null;
  refresh_expires_at: Date | null;
}

const inSeconds = (seconds: number | null | undefined): Date | null => (typeof seconds === 'number' ? new Date(Date.now() + seconds * 1000) : null);

/**
 * The GitHub authorization of each person who signed in, one per person, so Lyzard can open the pull
 * requests they ask for as them. Both tokens are encrypted with AES-256-GCM. GitHub limits them to what
 * the person and the App can both do, and the person can revoke them in their GitHub settings.
 */
@Injectable()
export class GrantsStore {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  async save(user: WebUser, grant: TokenGrant, keys: SessionKeys): Promise<void> {
    await this.pool.query(
      `INSERT INTO code_review_grants (user_id, login, token_enc, refresh_enc, expires_at, refresh_expires_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (user_id) DO UPDATE SET login = EXCLUDED.login, token_enc = EXCLUDED.token_enc, refresh_enc = EXCLUDED.refresh_enc,
         expires_at = EXCLUDED.expires_at, refresh_expires_at = EXCLUDED.refresh_expires_at, updated_at = now()`,
      [
        user.id,
        user.login,
        encrypt(grant.token, keys.tokens),
        grant.refreshToken ? encrypt(grant.refreshToken, keys.tokens) : null,
        inSeconds(grant.expiresIn),
        inSeconds(grant.refreshExpiresIn),
      ],
    );
  }

  /**
   * A working token of this person, renewed when it is about to expire. Null when they never signed in,
   * are blocked, or GitHub no longer honours the grant (it is deleted then). The row stays locked while it
   * is renewed: a refresh token works once, so two requests must not spend the same one.
   */
  async token(userId: number, github: WebGitHub, keys: SessionKeys): Promise<UserToken | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query<GrantRow>(
        `SELECT login, token_enc, refresh_enc, expires_at, refresh_expires_at FROM code_review_grants g
         WHERE user_id = $1 AND NOT EXISTS (SELECT 1 FROM code_review_access a WHERE a.user_id = g.user_id AND a.status = 'blocked')
         FOR UPDATE OF g`,
        [userId],
      );
      const row = result.rows[0];
      const answer = row ? await this.usable(row, github, keys) : null;
      if (row && !answer) await client.query('DELETE FROM code_review_grants WHERE user_id = $1', [userId]);
      if (answer?.renewed) {
        const { renewed } = answer;
        await client.query(
          `UPDATE code_review_grants SET token_enc = $2, refresh_enc = $3, expires_at = $4, refresh_expires_at = $5, updated_at = now() WHERE user_id = $1`,
          [
            userId,
            encrypt(renewed.token, keys.tokens),
            renewed.refreshToken ? encrypt(renewed.refreshToken, keys.tokens) : null,
            inSeconds(renewed.expiresIn),
            inSeconds(renewed.refreshExpiresIn),
          ],
        );
      }
      await client.query('COMMIT');
      return row && answer ? { token: answer.token, login: row.login } : null;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /** Grants nothing can renew any more. */
  async prune(): Promise<void> {
    await this.pool.query(
      `DELETE FROM code_review_grants WHERE refresh_expires_at < now() OR (refresh_enc IS NULL AND expires_at < now())`,
    );
  }

  private async usable(row: GrantRow, github: WebGitHub, keys: SessionKeys): Promise<{ token: string; renewed: TokenGrant | null } | null> {
    const token = decrypt(row.token_enc, keys.tokens);
    if (token === null) return null;
    if (!row.expires_at || row.expires_at.getTime() - Date.now() > MIN_LEFT_MS) return { token, renewed: null };
    const refreshToken = row.refresh_enc ? decrypt(row.refresh_enc, keys.tokens) : null;
    if (!refreshToken || (row.refresh_expires_at && row.refresh_expires_at.getTime() <= Date.now())) return null;
    try {
      const renewed = await github.refresh(refreshToken);
      return { token: renewed.token, renewed };
    } catch (error) {
      // Only GitHub's refusal ends the grant: an outage must not make the person sign in again.
      if (error instanceof OAuthError && error.refused) return null;
      throw error;
    }
  }
}
