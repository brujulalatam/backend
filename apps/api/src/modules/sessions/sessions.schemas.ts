import { doc, link, text, unixTime } from '@brujula/http';
import { z } from 'zod';
import type { Challenge, SignedMessage, WalletSession } from '@/modules/sessions/sessions.interfaces';
import { wallet } from '@/modules/shared/fields';

const TOKEN_EXAMPLE = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJHRFEuLi4ifQ.k3Jx…';
const MESSAGE_EXAMPLE = 'app.agentbrujula.com wants you to sign in with your Stellar account:\nGDQN…KMKL\n\nAudience: https://app.agentbrujula.com\n…';

export const ChallengeBody = z.strictObject({
  wallet: wallet('The wallet that will sign in.'),
  audience: doc(
    z.string().trim().max(200).optional(),
    'The site it signs in to. Left out, it is the `Origin` of the request, so a page never has to send it.',
    'https://app.agentbrujula.com',
  ),
});

export const ChallengeSchema = z
  .object({
    message: doc(z.string(), 'The text to sign as it is, with `signMessage` (SEP-53). It names the site, the network and when it expires.', MESSAGE_EXAMPLE),
    nonce: doc(z.string(), 'What makes this message work only once.', '0f3a6c1e9b7d4852'),
    audience: link('The site the message is for.', 'https://app.agentbrujula.com'),
    network: doc(z.string(), 'The network the message is for.', 'testnet'),
    issued_at: unixTime('When it was made.'),
    expires_at: unixTime('When it stops working.'),
    expires_in: doc(z.number().int(), 'How many seconds it works for.', 300),
  })
  .meta({ id: 'SignInChallenge' }) satisfies z.ZodType<Challenge>;

export const SignedMessageBody = z.strictObject({
  wallet: wallet('The wallet that signed.'),
  message: text('The `message` of the challenge, unchanged.', MESSAGE_EXAMPLE, 2_000),
  signature: text('The signature the wallet returned, in base64 or hexadecimal.', 'kq3T0x…9wBA==', 500),
}) satisfies z.ZodType<SignedMessage>;

export const RefreshBody = z.strictObject({
  refresh_token: text('The last refresh token of the session. It works once.', TOKEN_EXAMPLE, 4_000),
});

export const WalletSessionSchema = z
  .object({
    token: doc(z.string(), 'Goes in `Authorization: Bearer` of every call of the wallet.', TOKEN_EXAMPLE),
    token_type: doc(z.literal('Bearer'), 'How to send it.', 'Bearer'),
    expires_in: doc(z.number().int(), 'How many seconds the token works for.', 3600),
    refresh_token: doc(z.string(), 'Renews the session once, without a signature. Keep it as you would keep a password.', TOKEN_EXAMPLE),
    refresh_expires_in: doc(z.number().int(), 'How many seconds are left until the wallet has to sign again.', 604_800),
  })
  .meta({ id: 'WalletSession' }) satisfies z.ZodType<WalletSession>;
