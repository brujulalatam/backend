import { Account, Keypair, Memo, Operation, type Transaction, TransactionBuilder } from '@stellar/stellar-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { createMarketplaceApp, type Harness, walletAuthHeader } from '@test/marketplace/support/app';
import { signChallengeTx, signedXdrAuthHeader } from '@test/marketplace/auth/helpers';

/**
 * Port of agent/tests/test_wallet_auth_tx.py: the challenge transaction
 * endpoint and the signed-XDR format (Format 2) of `X-Wallet-Auth`, including
 * the DEV-72 challenge binding (memo + `manage_data auth_challenge`).
 * `GET /api/execute/{id}` answering 404 means auth passed.
 */
let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const EXECUTE = '/api/execute/nonexistent-task';

describe('GET /api/auth/challenge-tx', () => {
  it('returns the challenge and the unsigned XDR', async () => {
    h = await createMarketplaceApp();
    const resp = await h.request('/api/auth/challenge-tx');
    expect(resp.status).toBe(200);
    const data = (await resp.json()) as Record<string, unknown>;
    expect(data).toHaveProperty('challenge');
    expect(data).toHaveProperty('unsigned_xdr');
    expect(data).toHaveProperty('expires_in');
    expect(String(data.challenge)).toHaveLength(28); // uuid4 hex cut to the memo text limit
  });

  it('returns a valid Stellar transaction with a text memo', async () => {
    h = await createMarketplaceApp();
    const data = (await (await h.request('/api/auth/challenge-tx')).json()) as { unsigned_xdr: string };
    const tx = TransactionBuilder.fromXDR(data.unsigned_xdr, h.settings.stellar.passphrase) as Transaction;
    expect(tx.memo.type).toBe('text');
  });
});

describe('signed XDR auth', () => {
  it('accepts the signed XDR format', async () => {
    h = await createMarketplaceApp();
    const kp = Keypair.random();
    const { challenge, signedXdr } = await signChallengeTx(h, kp);
    const resp = await h.request(EXECUTE, {
      headers: { 'x-wallet-auth': signedXdrAuthHeader(kp.publicKey(), challenge, signedXdr) },
    });
    expect(resp.status).toBe(404);
  });

  it('still accepts the signature format (Format 1)', async () => {
    h = await createMarketplaceApp();
    const kp = Keypair.random();
    const challenge = h.challenge();
    // The original signed the raw challenge bytes; since SEP-53 was adopted
    // (wallet_auth.py:69, commit f084a22) the Python server answers that with
    // 403 too. Format 1 is a SEP-53 signature now.
    const resp = await h.request(EXECUTE, { headers: { 'x-wallet-auth': walletAuthHeader(kp, challenge) } });
    expect(resp.status).toBe(404);
  });

  it('rejects the wrong signer', async () => {
    h = await createMarketplaceApp();
    const real = Keypair.random();
    const imposter = Keypair.random();
    const { challenge, signedXdr } = await signChallengeTx(h, imposter, real.publicKey());
    const resp = await h.request(EXECUTE, {
      headers: { 'x-wallet-auth': signedXdrAuthHeader(real.publicKey(), challenge, signedXdr) },
    });
    expect(resp.status).toBe(403);
  });
});

describe('DEV-72 challenge binding', () => {
  it('rejects a stolen past transaction replayed with a fresh challenge', async () => {
    h = await createMarketplaceApp();
    const victim = Keypair.random();
    // A real transaction the victim signed before, with an unrelated memo.
    const past = new TransactionBuilder(new Account(victim.publicKey(), '0'), {
      fee: '100',
      networkPassphrase: h.settings.stellar.passphrase,
    })
      .addOperation(Operation.manageData({ name: 'user_pref', value: 'dark_mode' }))
      .addMemo(Memo.text('Coffee shop payment'))
      .setTimeout(300)
      .build();
    past.sign(victim);
    const { challenge: fresh } = await signChallengeTx(h, victim);

    const resp = await h.request(EXECUTE, {
      headers: { 'x-wallet-auth': signedXdrAuthHeader(victim.publicKey(), fresh, past.toXDR()) },
    });
    expect(resp.status).toBe(403);
    const detail = String(((await resp.json()) as { detail: unknown }).detail).toLowerCase();
    expect(detail.includes('memo') || detail.includes('auth_challenge') || detail.includes('manage_data')).toBe(true);
  });

  it('rejects an XDR signed for challenge A submitted with challenge B', async () => {
    h = await createMarketplaceApp();
    const kp = Keypair.random();
    const { signedXdr: signedA } = await signChallengeTx(h, kp);
    const { challenge: challengeB } = await signChallengeTx(h, kp);
    const resp = await h.request(EXECUTE, {
      headers: { 'x-wallet-auth': signedXdrAuthHeader(kp.publicKey(), challengeB, signedA) },
    });
    expect(resp.status).toBe(403);
  });

  it('rejects a source account that is not the claimed publicKey', async () => {
    h = await createMarketplaceApp();
    const a = Keypair.random();
    const b = Keypair.random();
    // A challenge issued without a key, so the request reaches the source
    // check: a transaction from `a` carrying it, presented as `b`.
    const challenge = h.challenge();
    const tx = new TransactionBuilder(new Account(a.publicKey(), '0'), {
      fee: '100',
      networkPassphrase: h.settings.stellar.passphrase,
    })
      .addOperation(Operation.manageData({ name: 'auth_challenge', value: challenge }))
      .addMemo(Memo.text(challenge.slice(0, 28)))
      .setTimeout(300)
      .build();
    tx.sign(a);
    const resp = await h.request(EXECUTE, {
      headers: { 'x-wallet-auth': signedXdrAuthHeader(b.publicKey(), challenge, tx.toXDR()) },
    });
    expect(resp.status).toBe(403);
    expect(((await resp.json()) as { detail: string }).detail).toBe(
      'Signed XDR source account does not match claimed publicKey',
    );
  });

  it('refuses a challenge bound to another key (401), before any signature check', async () => {
    h = await createMarketplaceApp();
    const a = Keypair.random();
    const b = Keypair.random();
    const { challenge, signedXdr } = await signChallengeTx(h, a);
    const resp = await h.request(EXECUTE, {
      headers: { 'x-wallet-auth': signedXdrAuthHeader(b.publicKey(), challenge, signedXdr) },
    });
    expect(resp.status).toBe(401);
    expect(((await resp.json()) as { detail: string }).detail).toBe(
      'Challenge was not issued by this server or has expired',
    );
  });
});
