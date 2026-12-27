import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AccessStore } from '@/access/access.store';
import { TEST_DATABASE_URL, type TestDatabase, testDatabase } from '@test/db';
import { testConfig } from '@test/helpers';

const ANA = 7;
const BRUNO = 8;

describe.skipIf(!TEST_DATABASE_URL)('the wallets of a person (Postgres)', () => {
  let db: TestDatabase;
  let access: AccessStore;

  beforeAll(async () => {
    db = await testDatabase();
    access = new AccessStore(db.pool, testConfig({ adminIds: [ANA] }));
  });
  afterAll(async () => db?.close());
  beforeEach(async () => {
    await db.pool.query('TRUNCATE code_review_access_wallets');
  });

  const walletsOf = async (id: number) => (await access.wallets(id)).map(({ wallet }) => wallet);

  it('lists the last one linked first', async () => {
    await access.linkWallet(ANA, 'GFIRST');
    await access.linkWallet(ANA, 'GSECOND');
    await access.linkWallet(BRUNO, 'GOTHER');

    expect(await walletsOf(ANA)).toEqual(['GSECOND', 'GFIRST']);
    expect((await access.wallets(ANA))[0]!.linkedAt).toBeInstanceOf(Date);
  });

  it('moves to the last person who proved it is theirs', async () => {
    await access.linkWallet(ANA, 'GSHARED');
    await access.linkWallet(BRUNO, 'GSHARED');

    expect(await walletsOf(ANA)).toEqual([]);
    expect(await walletsOf(BRUNO)).toEqual(['GSHARED']);
    expect(await access.walletApproved('GSHARED')).toBe(false);
  });

  it('unlinks only from its own person, and then it cannot hire', async () => {
    await access.linkWallet(ANA, 'GFIRST');

    expect(await access.unlinkWallet(BRUNO, 'GFIRST')).toBe(false);
    expect(await access.walletApproved('GFIRST')).toBe(true);
    expect(await access.unlinkWallet(ANA, 'GFIRST')).toBe(true);
    expect(await access.unlinkWallet(ANA, 'GFIRST')).toBe(false);
    expect(await access.walletApproved('GFIRST')).toBe(false);
  });
});
