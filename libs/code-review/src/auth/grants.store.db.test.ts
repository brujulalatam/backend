import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deriveSessionKeys } from '@/auth/crypto';
import { GrantsStore } from '@/auth/grants.store';
import { OAuthError, type TokenGrant, type WebGitHub } from '@/github/web-github';
import { TEST_DATABASE_URL, type TestDatabase, testDatabase } from '@test/db';

const user = { id: 7, login: 'ana', name: 'Ana', avatarUrl: 'https://avatars.githubusercontent.com/u/7' };
const keys = deriveSessionKeys('session-secret-0123456789');

describe.skipIf(!TEST_DATABASE_URL)('grants of GitHub (Postgres)', () => {
  let db: TestDatabase;

  beforeAll(async () => {
    db = await testDatabase();
  });
  afterAll(async () => db?.close());

  const refreshed: string[] = [];
  let answer: () => TokenGrant;
  const github = { refresh: async (token: string) => (refreshed.push(token), answer()) } as unknown as WebGitHub;

  it('keeps one encrypted grant per person and renews it once when it is about to expire', async () => {
    const grants = new GrantsStore(db.pool);
    expect(await grants.token(user.id, github, keys)).toBeNull();
    await grants.save(user, { token: 'ghu_1', expiresIn: 28_800, refreshToken: 'ghr_1', refreshExpiresIn: 1000 }, keys);
    expect(await grants.token(user.id, github, keys)).toEqual({ token: 'ghu_1', login: 'ana' });
    expect(refreshed).toEqual([]);

    await grants.save(user, { token: 'ghu_2', expiresIn: 60, refreshToken: 'ghr_2', refreshExpiresIn: 1000 }, keys);
    answer = () => ({ token: 'ghu_3', expiresIn: 28_800, refreshToken: 'ghr_3', refreshExpiresIn: 1000 });
    // Two jobs at once: the refresh token works once.
    const both = await Promise.all([grants.token(user.id, github, keys), grants.token(user.id, github, keys)]);
    expect(both).toEqual([{ token: 'ghu_3', login: 'ana' }, { token: 'ghu_3', login: 'ana' }]);
    expect(refreshed).toEqual(['ghr_2']);
    const { rows } = await db.pool.query<Record<string, unknown>>('SELECT * FROM code_review_grants');
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toMatch(/gh[ur]_/);
  });

  it('survives an outage, and forgets a grant GitHub refuses or a blocked person\'s', async () => {
    const grants = new GrantsStore(db.pool);
    const other = { ...user, id: 8, login: 'beto' };
    const save = () => grants.save(other, { token: 'ghu_1', expiresIn: 60, refreshToken: 'ghr_1', refreshExpiresIn: 1000 }, keys);
    await save();
    answer = () => {
      throw new OAuthError('GitHub answered 502');
    };
    await expect(grants.token(other.id, github, keys)).rejects.toThrow('502');
    answer = () => ({ token: 'ghu_4', expiresIn: 28_800 });
    expect(await grants.token(other.id, github, keys)).toMatchObject({ token: 'ghu_4' });

    await db.pool.query(`INSERT INTO code_review_access (user_id, login, status) VALUES (8, 'beto', 'blocked')`);
    expect(await grants.token(other.id, github, keys)).toBeNull();
    await db.pool.query('DELETE FROM code_review_access WHERE user_id = 8');

    await save();
    answer = () => {
      throw new OAuthError('bad_refresh_token', true);
    };
    expect(await grants.token(other.id, github, keys)).toBeNull();
    expect((await db.pool.query('SELECT 1 FROM code_review_grants WHERE user_id = 8')).rows).toHaveLength(0);
  });
});
