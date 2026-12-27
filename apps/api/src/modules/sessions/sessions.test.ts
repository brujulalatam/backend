import { Keypair } from '@stellar/stellar-sdk';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { SIGN_IN_TTL_SECONDS } from '@/marketplace/auth/sign-in-message';
import { sep53Digest } from '@/marketplace/auth/wallet-signature';
import { createApi, type Harness } from '@test/support/app';

const SITE = 'https://app.test';

describe('sessions', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createApi();
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  afterAll(() => h.close());

  const sign = (keypair: Keypair, message: string) => Buffer.from(keypair.sign(sep53Digest(message))).toString('base64');
  const challenge = (wallet: string, audience = SITE) => h.call('POST /sessions/challenges', { body: { wallet, audience } });

  async function signIn(keypair = Keypair.random()) {
    const wallet = keypair.publicKey();
    const { message } = (await challenge(wallet)).data;
    return h.call('POST /sessions', { body: { wallet, message, signature: sign(keypair, message) } });
  }
  const renew = (refresh_token: string) => h.call('POST /sessions/refresh', { body: { refresh_token } });

  it('starts one with a message the wallet signs, once', async () => {
    const keypair = Keypair.random();
    const wallet = keypair.publicKey();
    const issued = await challenge(wallet);
    expect(issued).toMatchObject({ status: 201, data: { audience: SITE, network: 'testnet', expires_in: SIGN_IN_TTL_SECONDS } });
    const { message } = issued.data;
    const body = { wallet, message, signature: sign(keypair, message) };

    const session = await h.call('POST /sessions', { body });
    expect(session).toMatchObject({ status: 201, code: 'created', data: { token_type: 'Bearer', expires_in: 3600, refresh_expires_in: 604_800 } });
    expect((await h.call('GET /profiles/me', { token: session.data.token })).data.wallet).toBe(wallet);

    expect(await h.call('POST /sessions', { body })).toMatchObject({ status: 401, code: 'sign_in_message_used' });
  });

  it('refuses the signature of another key, another message and another site', async () => {
    const wallet = Keypair.random().publicKey();
    const { message } = (await challenge(wallet)).data;
    const signature = sign(Keypair.random(), message);
    expect(await h.call('POST /sessions', { body: { wallet, message, signature } })).toMatchObject({ status: 403, code: 'wallet_signature_invalid' });
    const edited = { wallet, message: message.replace('app.test', 'evil.test'), signature };
    expect(await h.call('POST /sessions', { body: edited })).toMatchObject({ status: 401, code: 'sign_in_message_invalid' });
    expect(await challenge(wallet, 'https://evil.test')).toMatchObject({ status: 400, code: 'audience_not_allowed', data: { allowed: [SITE] } });
  });

  it('says which fields are missing', async () => {
    const { status, code, data } = await h.call('POST /sessions', { body: { wallet: 'GNOPE' } });
    expect([status, code]).toEqual([400, 'invalid_input']);
    expect(data.errors.map((error: { field: string }) => error.field).sort()).toEqual(['message', 'signature', 'wallet', 'wallet']);
  });

  it('renews without a new signature, and the used token is not taken again', async () => {
    const first = (await signIn()).data;
    const next = await renew(first.refresh_token);
    expect(next).toMatchObject({ status: 201, data: { expires_in: 3600 } });
    expect(next.data.refresh_token).not.toBe(first.refresh_token);
    expect((await h.call('GET /profiles/me', { token: next.data.token })).status).toBe(200);
    // Two tabs at once: the second one is told so, and the session goes on.
    expect(await renew(first.refresh_token)).toMatchObject({ status: 409, code: 'refresh_token_in_use' });
    expect((await renew(next.data.refresh_token)).status).toBe(201);
  });

  it('closes the whole session when a used token shows up later: somebody copied it', async () => {
    const first = (await signIn()).data;
    const owner = (await renew(first.refresh_token)).data;
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 120_000 });
    expect(await renew(first.refresh_token)).toMatchObject({ status: 401, code: 'session_closed' });
    expect(await renew(owner.refresh_token)).toMatchObject({ status: 401, code: 'session_closed' });
  });

  it('does not take one kind of token for the other', async () => {
    const { token, refresh_token } = (await signIn()).data;
    expect(await renew(token)).toMatchObject({ status: 401, code: 'refresh_token_invalid' });
    expect(await renew('a.b.c')).toMatchObject({ status: 401, code: 'refresh_token_invalid' });
    expect(await h.call('GET /profiles/me', { token: refresh_token })).toMatchObject({ status: 401, code: 'wallet_session_invalid' });
  });

  it.each(['token', 'refresh_token'] as const)('signs out with the %s', async (kind) => {
    const session = (await signIn()).data;
    expect(await h.call('DELETE /sessions/current', { token: session[kind] })).toMatchObject({ status: 200, data: null });
    expect(await renew(session.refresh_token)).toMatchObject({ status: 401, code: 'session_closed' });
  });

  it('tells a token that expired from one that was never valid', async () => {
    const { token } = (await signIn()).data;
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 3_700_000 });
    expect(await h.call('GET /profiles/me', { token })).toMatchObject({ status: 401, code: 'wallet_session_expired' });
    expect(await h.call('GET /profiles/me', { token: 'not.a.token' })).toMatchObject({ status: 401, code: 'wallet_session_invalid' });
    const unsigned = [{ alg: 'none', typ: 'JWT' }, { sub: 'x', exp: 9_999_999_999 }].map((part) => Buffer.from(JSON.stringify(part)).toString('base64url'));
    expect(await h.call('GET /profiles/me', { token: `${unsigned.join('.')}.` })).toMatchObject({ status: 401, code: 'wallet_session_invalid' });
    expect(await h.call('GET /profiles/me')).toMatchObject({ status: 401, code: 'wallet_session_required' });
  });
});
