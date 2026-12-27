import { Inject, Injectable } from '@nestjs/common';
import { PG_POOL } from '@brujula/database';
import type { Pool, PoolClient } from 'pg';
import type { CodeReviewConfig } from '@/config';
import { CODE_REVIEW_CONFIG } from '@/tokens';
import type { AccessPerson, AccessStatus, WebUser } from '@/types';
import { type Delivery, deliveryAction, deliveryInstallation } from '@/webhooks/events';

interface Account {
  id: number;
  login: string;
  type: string;
  avatarUrl: string;
}

export interface LinkedWallet {
  wallet: string;
  linkedAt: Date;
}

export interface PeopleFilter {
  status?: AccessStatus;
  limit: number;
  offset: number;
}

interface PersonRow {
  user_id: string;
  login: string;
  name: string | null;
  avatar_url: string;
  status: AccessStatus;
  requested_at: Date;
  decided_at: Date | null;
  decided_by: string | null;
  installations: string[];
}

const SELECT_PEOPLE = `SELECT a.*, ARRAY(
    SELECT i.account_login FROM code_review_installations i
    WHERE a.user_id IN (i.account_id, i.installed_by) ORDER BY i.account_login
  ) AS installations FROM code_review_access a`;

const toPerson = (row: PersonRow): AccessPerson => ({
  user: { id: Number(row.user_id), login: row.login, name: row.name, avatarUrl: row.avatar_url },
  status: row.status,
  requestedAt: row.requested_at.toISOString(),
  decidedAt: row.decided_at?.toISOString() ?? null,
  decidedBy: row.decided_by,
  installations: row.installations,
});

function account(value: unknown): Account | null {
  if (!value || typeof value !== 'object') return null;
  const { id, login, type, avatar_url: avatarUrl } = value as Record<string, unknown>;
  if (typeof id !== 'number' || typeof login !== 'string') return null;
  return { id, login, type: typeof type === 'string' ? type : 'User', avatarUrl: typeof avatarUrl === 'string' ? avatarUrl : '' };
}

/**
 * Who may use Brújula's agents. The GitHub App is public, so anyone can sign in and install it, but reviews,
 * plans and hires spend the team's money: everyone starts on a waitlist (`pending`) until an admin (`CODE_REVIEW_ADMIN_IDS`)
 * approves them, and webhooks only count from installations of an approved person. People are keyed by
 * GitHub's numeric id, because a login can be renamed and then taken by someone else.
 */
@Injectable()
export class AccessStore {
  private readonly admins: number[];

  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    @Inject(CODE_REVIEW_CONFIG) config: CodeReviewConfig,
  ) {
    this.admins = config.adminIds;
  }

  isAdmin(userId: number): boolean {
    return this.admins.includes(userId);
  }

  /** Puts a person on the waitlist, or refreshes their profile when they are already known. */
  async register(user: WebUser): Promise<void> {
    await this.pool.query(
      `INSERT INTO code_review_access (user_id, login, name, avatar_url) VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id) DO UPDATE SET login = EXCLUDED.login, name = EXCLUDED.name, avatar_url = EXCLUDED.avatar_url`,
      [user.id, user.login, user.name, user.avatarUrl],
    );
  }

  /** Admins are always approved; someone never registered is still waiting. */
  async status(userId: number): Promise<AccessStatus> {
    if (this.isAdmin(userId)) return 'approved';
    const result = await this.pool.query<{ status: AccessStatus }>('SELECT status FROM code_review_access WHERE user_id = $1', [userId]);
    return result.rows[0]?.status ?? 'pending';
  }

  async pendingCount(): Promise<number> {
    const result = await this.pool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM code_review_access WHERE status = 'pending' AND user_id <> ALL($1::bigint[])`,
      [this.admins],
    );
    return result.rows[0]?.count ?? 0;
  }

  /** Everyone but the admins, those waiting first, with the accounts each one installed Lyzard on. */
  async people(filter: PeopleFilter): Promise<{ items: AccessPerson[]; total: number }> {
    const where = `a.user_id <> ALL($1::bigint[]) AND ($2::text IS NULL OR a.status = $2)`;
    const [rows, total] = await Promise.all([
      this.pool.query<PersonRow>(
        `${SELECT_PEOPLE} WHERE ${where}
         ORDER BY (a.status = 'pending') DESC, COALESCE(a.decided_at, a.requested_at) DESC, a.user_id LIMIT $3 OFFSET $4`,
        [this.admins, filter.status ?? null, filter.limit, filter.offset],
      ),
      this.pool.query<{ count: number }>(`SELECT count(*)::int AS count FROM code_review_access a WHERE ${where}`, [this.admins, filter.status ?? null]),
    ]);
    return { items: rows.rows.map(toPerson), total: total.rows[0]?.count ?? 0 };
  }

  async find(userId: number): Promise<AccessPerson | null> {
    const result = await this.pool.query<PersonRow>(`${SELECT_PEOPLE} WHERE a.user_id = $1`, [userId]);
    return result.rows[0] ? toPerson(result.rows[0]) : null;
  }

  /** False when nobody with that id ever asked for access. */
  async decide(userId: number, status: Exclude<AccessStatus, 'pending'>, decidedBy: string): Promise<boolean> {
    const result = await this.pool.query(
      'UPDATE code_review_access SET status = $2, decided_at = now(), decided_by = $3 WHERE user_id = $1',
      [userId, status, decidedBy],
    );
    return (result.rowCount ?? 0) > 0;
  }

  /** A wallet belongs to one person: the last one who proved control of it. */
  async linkWallet(userId: number, wallet: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO code_review_access_wallets (wallet, user_id) VALUES ($1, $2)
       ON CONFLICT (wallet) DO UPDATE SET user_id = EXCLUDED.user_id, linked_at = now()`,
      [wallet, userId],
    );
  }

  /** False when the wallet is not of this person. */
  async unlinkWallet(userId: number, wallet: string): Promise<boolean> {
    const result = await this.pool.query('DELETE FROM code_review_access_wallets WHERE wallet = $1 AND user_id = $2', [wallet, userId]);
    return (result.rowCount ?? 0) > 0;
  }

  /** The wallets of a person, the last one linked first. */
  async wallets(userId: number): Promise<LinkedWallet[]> {
    const result = await this.pool.query<{ wallet: string; linked_at: Date }>(
      'SELECT wallet, linked_at FROM code_review_access_wallets WHERE user_id = $1 ORDER BY linked_at DESC, wallet',
      [userId],
    );
    return result.rows.map((row) => ({ wallet: row.wallet, linkedAt: row.linked_at }));
  }

  async walletApproved(wallet: string): Promise<boolean> {
    const result = await this.pool.query<{ user_id: string }>('SELECT user_id FROM code_review_access_wallets WHERE wallet = $1', [wallet]);
    const row = result.rows[0];
    return !!row && (await this.status(Number(row.user_id))) === 'approved';
  }

  /**
   * Keeps track of whose installation a delivery comes from. GitHub names the installer only in the
   * `installation*` events (only an administrator of the account can cause those); the rest name the
   * account. Whoever installs Lyzard joins the waitlist even if they never signed in to the dashboard.
   */
  async trackInstallation(delivery: Delivery, db: PoolClient): Promise<void> {
    const id = deliveryInstallation(delivery.payload);
    if (id === null) return;
    const managed = delivery.event === 'installation' || delivery.event === 'installation_repositories';
    if (delivery.event === 'installation' && deliveryAction(delivery.payload) === 'deleted') {
      await db.query('DELETE FROM code_review_installations WHERE installation_id = $1', [id]);
      return;
    }
    const source = (managed ? delivery.payload.installation : delivery.payload.repository) as Record<string, unknown> | undefined;
    const owner = account(managed ? source?.account : source?.owner);
    if (!owner) return;
    const sender = managed ? account(delivery.payload.sender) : null;
    const installer = sender?.type === 'User' ? sender : null;
    await db.query(
      `INSERT INTO code_review_installations (installation_id, account_id, account_login, installed_by) VALUES ($1, $2, $3, $4)
       ON CONFLICT (installation_id) DO UPDATE SET account_id = EXCLUDED.account_id, account_login = EXCLUDED.account_login,
         installed_by = COALESCE(code_review_installations.installed_by, EXCLUDED.installed_by)`,
      [id, owner.id, owner.login, installer?.id ?? null],
    );
    if (installer) {
      await db.query(
        `INSERT INTO code_review_access (user_id, login, avatar_url) VALUES ($1, $2, $3) ON CONFLICT (user_id) DO NOTHING`,
        [installer.id, installer.login, installer.avatarUrl],
      );
    }
  }

  /** The installations Lyzard works for: of an approved person or an admin, or from before the waitlist. */
  async enabledInstallations(): Promise<number[]> {
    const result = await this.pool.query<{ id: string }>(`${ENABLED} ORDER BY i.installation_id`, [this.admins]);
    return result.rows.map((row) => Number(row.id));
  }

  async installationEnabled(installationId: number | null, db: Pool | PoolClient = this.pool): Promise<boolean> {
    if (installationId === null) return false;
    const result = await db.query(`${ENABLED} AND i.installation_id = $2`, [this.admins, installationId]);
    return (result.rowCount ?? 0) > 0;
  }
}

/** `$1`: the admins' ids. */
const ENABLED = `SELECT i.installation_id::text AS id FROM code_review_installations i
  WHERE (i.trusted OR i.account_id = ANY($1::bigint[]) OR i.installed_by = ANY($1::bigint[]) OR EXISTS (
    SELECT 1 FROM code_review_access a WHERE a.status = 'approved' AND a.user_id IN (i.account_id, i.installed_by)))`;
