import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { attempt } from '@brujula/http';
import { StrKey } from '@stellar/stellar-sdk';

/**
 * The SEP-53 sign-in message: what a wallet shows its user and signs (`signMessage`), naming the account, the
 * site it signs in to (audience), a nonce, when it was issued and when it expires.
 *
 *   agentbrujula.com wants you to sign in with your Stellar account:
 *   GABC...
 *
 *   Audience: https://agentbrujula.com
 *   Network: testnet
 *   Nonce: 0f3a...
 *   Issued At: 2026-12-20T00:00:00Z
 *   Expiration Time: 2026-12-20T00:05:00Z
 *
 * The nonce is `random || HMAC(server key, every other field)`, so the server recognises a message it issued
 * without storing it, and a signature made for another account, audience, network or time window is refused.
 * Each nonce signs in once (it is claimed in the nonce table).
 */
export const SIGN_IN_TTL_SECONDS = 300;
const FUTURE_SKEW_SECONDS = 30;
const RANDOM_BYTES = 16;
const MAC_BYTES = 16;

export interface SignInFields {
  address: string;
  audience: string;
  network: string;
  nonce: string;
  issuedAt: number;
  expiresAt: number;
}

function iso(seconds: number): string {
  return new Date(seconds * 1000).toISOString().replace('.000Z', 'Z');
}

function parseIso(text: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(text)) return null;
  const ms = Date.parse(text);
  return Number.isNaN(ms) ? null : ms / 1000;
}

export function renderSignInMessage(fields: SignInFields): string {
  const host = new URL(fields.audience).host;
  return [
    `${host} wants you to sign in with your Stellar account:`,
    fields.address,
    '',
    `Audience: ${fields.audience}`,
    `Network: ${fields.network}`,
    `Nonce: ${fields.nonce}`,
    `Issued At: ${iso(fields.issuedAt)}`,
    `Expiration Time: ${iso(fields.expiresAt)}`,
  ].join('\n');
}

/** Parse a message in exactly the rendered form; null for anything else. */
export function parseSignInMessage(message: string): SignInFields | null {
  const lines = message.split('\n');
  if (lines.length !== 8 || lines[2] !== '') return null;
  const field = (line: string | undefined, name: string): string | null =>
    line && line.startsWith(`${name}: `) ? line.slice(name.length + 2) : null;
  const address = lines[1] ?? '';
  const audience = field(lines[3], 'Audience');
  const network = field(lines[4], 'Network');
  const nonce = field(lines[5], 'Nonce');
  const issuedAt = parseIso(field(lines[6], 'Issued At') ?? '');
  const expiresAt = parseIso(field(lines[7], 'Expiration Time') ?? '');
  if (!audience || !network || !nonce || issuedAt === null || expiresAt === null) return null;
  if (!StrKey.isValidEd25519PublicKey(address)) return null;
  const host = attempt(() => new URL(audience).host);
  if (!host || lines[0] !== `${host} wants you to sign in with your Stellar account:`) return null;
  const fields = { address, audience, network, nonce, issuedAt, expiresAt };
  return renderSignInMessage(fields) === message ? fields : null;
}

export class SignInMessages {
  constructor(private readonly key: Buffer) {}

  private mac(fields: Omit<SignInFields, 'nonce'>, random: Buffer): Buffer {
    return createHmac('sha256', this.key)
      .update('brujula-sep53-sign-in\n')
      .update([fields.address, fields.audience, fields.network, fields.issuedAt, fields.expiresAt].join('\n'))
      .update('\n')
      .update(random)
      .digest()
      .subarray(0, MAC_BYTES);
  }

  issue(address: string, audience: string, network: string, now = Math.floor(Date.now() / 1000)): {
    message: string;
    fields: SignInFields;
  } {
    const base = { address, audience, network, issuedAt: now, expiresAt: now + SIGN_IN_TTL_SECONDS };
    const random = randomBytes(RANDOM_BYTES);
    const nonce = Buffer.concat([random, this.mac(base, random)]).toString('hex');
    const fields = { ...base, nonce };
    return { message: renderSignInMessage(fields), fields };
  }

  /**
   * The reason `message` is not a valid sign-in for `address` right now, or null when it is. Checks the format,
   * the account, an allowed audience, the network, the time window and that this server issued the nonce.
   */
  problem(
    message: string,
    address: string,
    audiences: string[],
    network: string,
    now = Math.floor(Date.now() / 1000),
  ): string | null {
    const fields = parseSignInMessage(message);
    if (!fields) return 'The message is not a Brújula sign-in message';
    if (fields.address !== address) return 'The message is for a different account';
    if (!audiences.includes(fields.audience)) return `The audience ${fields.audience} is not accepted here`;
    if (fields.network !== network) return `The message is for ${fields.network}, this is ${network}`;
    if (fields.expiresAt - fields.issuedAt !== SIGN_IN_TTL_SECONDS) return 'The message has an invalid validity window';
    if (fields.issuedAt > now + FUTURE_SKEW_SECONDS) return 'The message is issued in the future';
    if (now > fields.expiresAt) return 'The message has expired';
    const raw = /^[0-9a-f]+$/.test(fields.nonce) ? Buffer.from(fields.nonce, 'hex') : Buffer.alloc(0);
    if (raw.length !== RANDOM_BYTES + MAC_BYTES) return 'The nonce was not issued by this server';
    const expected = this.mac(fields, raw.subarray(0, RANDOM_BYTES));
    if (!timingSafeEqual(expected, raw.subarray(RANDOM_BYTES))) return 'The nonce was not issued by this server';
    return null;
  }
}
