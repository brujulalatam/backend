import { type AccessPolicy, defineEndpoint, PUBLIC } from '@brujula/http';
import { ChallengeBody, ChallengeSchema, RefreshBody, SignedMessageBody, WalletSessionSchema } from '@/modules/sessions/sessions.schemas';

export const SESSIONS = {
  path: 'sessions',
  title: 'Wallet sessions',
  description:
    'How a Stellar wallet signs in: ask for a message, sign it, and exchange the signature for a session. Signing in never sends a transaction or costs anything.',
};

const ANY_TOKEN: AccessPolicy = { ...PUBLIC, description: 'Takes either token of the session, expired or not.', security: 'walletSession' };

export const createChallenge = defineEndpoint({
  method: 'POST',
  path: '/challenges',
  summary: 'Ask for the message to sign',
  description:
    'The first step to sign in. The message names the site, the wallet and the network, works once and for five minutes. Sign it with `signMessage` and send the signature to `POST /api/v2/sessions`.',
  access: PUBLIC,
  limit: '60/minute',
  body: ChallengeBody,
  answer: ChallengeSchema,
  success: 'created',
  message: 'Sign this message with the wallet',
  errors: ['audience_not_allowed'],
});

export const createSession = defineEndpoint({
  method: 'POST',
  path: '/',
  summary: 'Sign in',
  description:
    'Exchanges the signed message for a session. The `token` works for a while and the `refresh_token` renews it without asking the person to sign again. It proves control of the key, not of the account: on an account with several signers, any of them can sign in.',
  access: PUBLIC,
  limit: '30/hour',
  body: SignedMessageBody,
  answer: WalletSessionSchema,
  success: 'created',
  message: 'Signed in',
  errors: ['sign_in_message_invalid', 'sign_in_message_used', 'wallet_signature_invalid'],
});

export const refreshSession = defineEndpoint({
  method: 'POST',
  path: '/refresh',
  summary: 'Renew the session',
  description:
    'Gives new tokens without a signature while the session is young enough. Each refresh token works once. If two tabs renew at the same time, the second gets `refresh_token_in_use` and goes on with the tokens of the first. A refresh token used again later was copied: the whole session is closed.',
  access: PUBLIC,
  body: RefreshBody,
  answer: WalletSessionSchema,
  success: 'created',
  message: 'Session renewed',
  errors: ['refresh_token_invalid', 'refresh_token_in_use', 'session_expired', 'session_closed'],
});

export const closeSession = defineEndpoint({
  method: 'DELETE',
  path: '/current',
  summary: 'Sign out',
  description:
    'Closes the session, so it cannot be renewed. A `token` already given works until it expires. It answers the same for any token, so it never tells which ones are valid.',
  access: ANY_TOKEN,
  message: 'Signed out',
});
