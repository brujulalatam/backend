import { doc, isoTime } from '@brujula/http';
import { z } from 'zod';
import { UserSchema } from '@/modules/shared/schemas';

/** At least 32 random bytes, base64url. */
const NONCE = /^[A-Za-z0-9_-]{43,256}$/;
const NONCE_EXAMPLE = 'pZ7x2mY0c1Vq8r5t9Lk3nB6hJ4gF1dS0aQwErTyUiOp';

export const StartQuery = z.object({
  nonce: doc(z.string().regex(NONCE), 'At least 32 random bytes in base64url, kept in an httpOnly cookie of the site. The ticket only works with it.', NONCE_EXAMPLE),
  returnTo: doc(z.string().max(1000).optional(), 'Where to go afterwards: a path of the dashboard. Anything else goes to `/code-review`.', '/code-review'),
});

export const CallbackQuerySchema = z.object({
  code: doc(z.string().optional(), 'The code of GitHub.', 'a1b2c3'),
  state: doc(z.string().optional(), 'The state this API sent.', 'xyz'),
});

export const TicketBody = z.strictObject({
  ticket: doc(z.string().min(1).max(200), 'The ticket GitHub came back with. It works once, for a minute.', 'Yh3k…'),
  nonce: doc(z.string().min(1).max(256), 'The nonce this browser started with.', NONCE_EXAMPLE),
});

export const GitHubSessionSchema = z
  .object({
    token: doc(z.string(), 'The session: send it as `Authorization: Bearer …`. Keep it on the server.', 'q8Zt…'),
    expiresAt: isoTime('When it ends: at most eight hours later.'),
    user: UserSchema,
  })
  .meta({ id: 'GitHubSession' });

export const ClosedSchema = z.object({ closed: doc(z.literal(true), 'The session no longer works.') });
