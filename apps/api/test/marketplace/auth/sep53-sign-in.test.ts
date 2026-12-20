import { Keypair } from '@stellar/stellar-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { parseSignInMessage, renderSignInMessage, SIGN_IN_TTL_SECONDS, SignInMessages } from '@/marketplace/auth/sign-in-message';
import { sep53Sign } from '@test/marketplace/auth/helpers';
import { createMarketplaceApp, type Harness, postJson } from '@test/marketplace/support/app';

/**
 * SEP-53 wallet sign-in: a readable message naming the account, the audience (the site asking), the network, a
 * server-issued nonce and a five-minute window, signed by the wallet. No password and no stored challenge: the
 * nonce carries its own MAC and is claimed once.
 */
const AUDIENCE = 'https://app.test';
const NOW = 1_800_000_000;

describe('sign-in messages', () => {
  const messages = new SignInMessages(Buffer.alloc(32, 7));
  const kp = Keypair.random();

  it('round-trips through the exact text format', () => {
    const { message, fields } = messages.issue(kp.publicKey(), AUDIENCE, 'testnet', NOW);
    expect(message.split('\n')[0]).toBe('app.test wants you to sign in with your Stellar account:');
    expect(parseSignInMessage(message)).toEqual(fields);
    expect(renderSignInMessage(fields)).toBe(message);
    expect(fields.expiresAt - fields.issuedAt).toBe(SIGN_IN_TTL_SECONDS);
  });

  it('accepts its own message within the window', () => {
    const { message } = messages.issue(kp.publicKey(), AUDIENCE, 'testnet', NOW);
    expect(messages.problem(message, kp.publicKey(), [AUDIENCE], 'testnet', NOW + 60)).toBeNull();
  });

  it('refuses the wrong account, audience or network', () => {
    const { message } = messages.issue(kp.publicKey(), AUDIENCE, 'testnet', NOW);
    expect(messages.problem(message, Keypair.random().publicKey(), [AUDIENCE], 'testnet', NOW)).toMatch(/different account/);
    expect(messages.problem(message, kp.publicKey(), ['https://evil.test'], 'testnet', NOW)).toMatch(/audience/);
    expect(messages.problem(message, kp.publicKey(), [AUDIENCE], 'mainnet', NOW)).toMatch(/testnet, this is mainnet/);
  });

  it('refuses an expired message and one from the future', () => {
    const { message } = messages.issue(kp.publicKey(), AUDIENCE, 'testnet', NOW);
    expect(messages.problem(message, kp.publicKey(), [AUDIENCE], 'testnet', NOW + SIGN_IN_TTL_SECONDS + 1)).toMatch(/expired/);
    expect(messages.problem(message, kp.publicKey(), [AUDIENCE], 'testnet', NOW - 600)).toMatch(/future/);
  });

  it('refuses a nonce another server issued and any edited text', () => {
    const foreign = new SignInMessages(Buffer.alloc(32, 9)).issue(kp.publicKey(), AUDIENCE, 'testnet', NOW).message;
    expect(messages.problem(foreign, kp.publicKey(), [AUDIENCE], 'testnet', NOW)).toMatch(/not issued by this server/);
    const { message } = messages.issue(kp.publicKey(), AUDIENCE, 'testnet', NOW);
    const longer = message.replace(/Expiration Time: .*/, `Expiration Time: ${new Date((NOW + 3600) * 1000).toISOString().replace('.000Z', 'Z')}`);
    expect(messages.problem(longer, kp.publicKey(), [AUDIENCE], 'testnet', NOW)).toMatch(/validity window/);
    expect(messages.problem(`${message}\n`, kp.publicKey(), [AUDIENCE], 'testnet', NOW)).toMatch(/not a Brújula sign-in/);
  });
});

describe('GET /api/auth/sep53-challenge + POST /api/auth/session', () => {
  let h: Harness;
  afterEach(async () => h?.close());

  async function challenge(kp: Keypair, audience = AUDIENCE): Promise<Response> {
    return h.request(`/api/auth/sep53-challenge?public_key=${kp.publicKey()}&audience=${encodeURIComponent(audience)}`);
  }

  it('signs in with a signed message and refuses it the second time', async () => {
    h = await createMarketplaceApp();
    const kp = Keypair.random();
    const issued = await challenge(kp);
    expect(issued.status).toBe(200);
    const body = (await issued.json()) as { message: string; expires_in: number; audience: string };
    expect(body.audience).toBe(AUDIENCE);
    expect(body.expires_in).toBe(SIGN_IN_TTL_SECONDS);
    const signature = sep53Sign(kp, body.message).toString('base64');
    const session = await h.request('/api/auth/session', postJson({ publicKey: kp.publicKey(), message: body.message, signature }));
    expect(session.status).toBe(200);
    expect(((await session.json()) as { token: string }).token.length).toBeGreaterThan(50);
    const replay = await h.request('/api/auth/session', postJson({ publicKey: kp.publicKey(), message: body.message, signature }));
    expect(replay.status).toBe(401);
  });

  it('refuses a signature by another key and an audience it does not serve', async () => {
    h = await createMarketplaceApp();
    const kp = Keypair.random();
    const { message } = (await (await challenge(kp)).json()) as { message: string };
    const forged = sep53Sign(Keypair.random(), message).toString('base64');
    const resp = await h.request('/api/auth/session', postJson({ publicKey: kp.publicKey(), message, signature: forged }));
    expect(resp.status).toBe(403);
    expect((await challenge(kp, 'https://evil.test')).status).toBe(400);
  });

  it('turns the legacy challenge sign-in off when asked', async () => {
    h = await createMarketplaceApp({ env: { LEGACY_WALLET_CHALLENGES: 'false' } });
    const kp = Keypair.random();
    const legacy = h.challenge(kp.publicKey());
    const resp = await h.request(
      '/api/auth/session',
      postJson({ publicKey: kp.publicKey(), challenge: legacy, signature: sep53Sign(kp, legacy).toString('base64') }),
    );
    expect(resp.status).toBe(410);
  });
});
