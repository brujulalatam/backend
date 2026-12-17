import type { IncomingMessage } from 'node:http';
import type { SessionContext } from '@/auth/sessions.store';

/** The parts of Express's request the module uses (`rawBody` comes from `NestFactory.create(..., { rawBody: true })`). */
export interface ApiRequest extends IncomingMessage {
  rawBody?: Buffer;
  ip?: string;
  /** Set by `SessionGuard` on the dashboard routes. */
  codeReview?: SessionContext;
}

/** The parts of Express's response the module uses when it answers by hand. */
export interface ApiResponse {
  status(code: number): ApiResponse;
  json(body: unknown): unknown;
  end(): unknown;
  redirect(status: number, url: string): unknown;
  setHeader(name: string, value: string | number | readonly string[]): unknown;
  on(event: 'close', listener: () => void): unknown;
  readonly writableFinished: boolean;
  readonly headersSent: boolean;
}

/** `Authorization: Bearer <token>`, or null. */
export function bearerToken(request: Pick<IncomingMessage, 'headers'>): string | null {
  const header = request.headers.authorization;
  if (typeof header !== 'string') return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match?.[1] ?? null;
}

/**
 * The caller's address for rate limits: Cloudflare's header, then nginx's, then the socket. Behind the
 * VPS proxy the socket address is the proxy's own.
 */
export function clientIp(request: Pick<ApiRequest, 'headers' | 'socket' | 'ip'>): string {
  const header = (name: string): string | null => {
    const value = request.headers[name];
    const first = (Array.isArray(value) ? value[0] : value)?.split(',')[0]?.trim();
    return first ? first : null;
  };
  return header('cf-connecting-ip') ?? header('x-real-ip') ?? header('x-forwarded-for') ?? request.ip ?? request.socket?.remoteAddress ?? 'unknown';
}

export function parseCookies(header: string | undefined): Map<string, string> {
  const cookies = new Map<string, string>();
  for (const part of (header ?? '').split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    const name = part.slice(0, index).trim();
    if (name && !cookies.has(name)) cookies.set(name, part.slice(index + 1).trim());
  }
  return cookies;
}

export interface CookieOptions {
  maxAge: number;
  secure: boolean;
  path: string;
}

/** HttpOnly, SameSite=Lax (the OAuth callback is a top-level GET from github.com). */
export function serializeCookie(name: string, value: string, options: CookieOptions): string {
  const parts = [`${name}=${value}`, `Path=${options.path}`, 'HttpOnly', 'SameSite=Lax', `Max-Age=${Math.max(0, Math.floor(options.maxAge))}`];
  if (options.secure) parts.push('Secure');
  return parts.join('; ');
}
