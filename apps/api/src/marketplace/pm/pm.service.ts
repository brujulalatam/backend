import { createHmac, timingSafeEqual } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { Request, Response } from 'express';
import { MARKETPLACE_SETTINGS, type MarketplaceSettings } from '@/marketplace/config/settings';
import { StellarChain } from '@/marketplace/stellar/chain';

/**
 * `POST /api/pm`: the PM's door into mcp-meta, moved from the dashboard's
 * Next.js route with the same request and response bodies. The user-facing
 * error messages stay in Spanish: the dashboard shows them as they are.
 *
 * Differences from the Next.js route, both required by the move: the session
 * JWT arrives as `Authorization: Bearer <token>` (the dashboard reads it from
 * its httpOnly cookie and forwards it from its server), and this is the
 * process that holds the mcp-meta key.
 */
export type SessionFailure = 'no_session' | 'malformed' | 'bad_signature' | 'expired' | 'no_subject' | 'no_secret';

export type SessionResult =
  | { ok: true; session: { address: string; expiresAt: number } }
  | { ok: false; reason: SessionFailure };

/** Only these two operations: an open proxy to `/v1/execute` would let anyone run any pod. */
const ALLOWED = new Set(['plan', 'revise']);
/** A plan is one long generation (about ninety seconds on a free model, plus one retry). */
export const PM_TIMEOUT_MS = 300_000;
const WINDOW_MS = 60 * 60 * 1000;

function base64urlToBuffer(value: string): Buffer {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(padded.padEnd(Math.ceil(padded.length / 4) * 4, '='), 'base64');
}

function sessionSecret(): string | null {
  const value = process.env.SESSION_TOKEN_SECRET?.trim();
  return value && value.length >= 32 ? value : null;
}

/** The Next.js `verifySession`, unchanged: HS256 over `header.payload`, then `exp`, then `sub`. */
export function verifySession(token: string | undefined | null): SessionResult {
  if (!token) return { ok: false, reason: 'no_session' };
  const key = sessionSecret();
  if (!key) return { ok: false, reason: 'no_secret' };

  const parts = token.split('.');
  if (parts.length !== 3) return { ok: false, reason: 'malformed' };
  const [headerB64, payloadB64, signatureB64] = parts as [string, string, string];

  // HS256, fixed. The header is not consulted on purpose.
  const expected = createHmac('sha256', key).update(`${headerB64}.${payloadB64}`).digest();
  const given = base64urlToBuffer(signatureB64);
  if (given.length !== expected.length) return { ok: false, reason: 'bad_signature' };
  if (!timingSafeEqual(given, expected)) return { ok: false, reason: 'bad_signature' };

  let payload: { sub?: unknown; exp?: unknown; typ?: unknown };
  try {
    payload = JSON.parse(base64urlToBuffer(payloadB64).toString('utf8')) as { sub?: unknown; exp?: unknown; typ?: unknown };
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (payload === null || typeof payload !== 'object') return { ok: false, reason: 'malformed' };
  // A refresh token (`typ: refresh`) renews a session; it is never a session itself.
  if (payload.typ !== undefined) return { ok: false, reason: 'malformed' };

  const exp = typeof payload.exp === 'number' ? payload.exp : 0;
  // Checked after the signature: a forged expired token reads as forged.
  if (!exp || Date.now() / 1000 >= exp) return { ok: false, reason: 'expired' };

  const sub = typeof payload.sub === 'string' ? payload.sub.trim() : '';
  if (!sub) return { ok: false, reason: 'no_subject' };
  return { ok: true, session: { address: sub, expiresAt: exp } };
}

/** The bearer token, or undefined (which reads as `no_session`). */
export function bearerToken(req: Request): string | undefined {
  const header = req.header('authorization') ?? '';
  if (!header.startsWith('Bearer ')) return undefined;
  return header.slice('Bearer '.length).trim() || undefined;
}

export type BodyResult = { ok: true; value: unknown } | { ok: false };

function readStream(req: Request): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer | string) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/**
 * `await request.json()`: the raw body parsed as JSON whatever the
 * Content-Type, as the Next.js route read it. Uses the raw bytes Nest keeps
 * (`rawBody: true`), or reads the stream when no parser consumed it.
 */
export async function readJsonBody(req: Request): Promise<BodyResult> {
  const raw = (req as Request & { rawBody?: Buffer }).rawBody;
  let text: string;
  if (Buffer.isBuffer(raw)) text = raw.toString('utf8');
  else if (req.readableEnded || req.body !== undefined) {
    if (req.body === undefined) return { ok: false };
    return { ok: true, value: req.body };
  } else text = await readStream(req);
  try {
    return { ok: true, value: JSON.parse(text.replace(/^\uFEFF/, '')) as unknown };
  } catch {
    return { ok: false };
  }
}

@Injectable()
export class PmService {
  /** Recent plan timestamps per wallet: in memory on purpose, as in the original. */
  private readonly recent = new Map<string, number[]>();

  constructor(
    private readonly chain: StellarChain,
    @Inject(MARKETPLACE_SETTINGS) private readonly settings: MarketplaceSettings,
  ) {}

  private get plansPerHour(): number {
    return this.settings.pmPlansPerHour;
  }

  /** `process.env.MCP_META_URL || "http://127.0.0.1:9876"`, without a trailing slash. */
  private mcpUrl(): string {
    return (process.env.MCP_META_URL || 'http://127.0.0.1:9876').replace(/\/$/, '');
  }

  /** The paid key when there is one, the free key otherwise: the PM is this product calling its own agent. */
  private apiKey(): string {
    return process.env.AUTH_PAID_KEY || process.env.AUTH_FREE_KEY || '';
  }

  rateLimit(address: string): { allowed: boolean; retryAfterSeconds: number } {
    const now = Date.now();
    const cutoff = now - WINDOW_MS;
    const hits = (this.recent.get(address) ?? []).filter((t) => t > cutoff);
    if (hits.length >= this.plansPerHour) {
      this.recent.set(address, hits);
      const retryAfterSeconds = Math.max(1, Math.ceil(((hits[0] as number) + WINDOW_MS - now) / 1000));
      return { allowed: false, retryAfterSeconds };
    }
    hits.push(now);
    this.recent.set(address, hits);
    if (this.recent.size > 5000) {
      for (const [key, times] of this.recent) if (!times.some((t) => t > cutoff)) this.recent.delete(key);
    }
    return { allowed: true, retryAfterSeconds: 0 };
  }

  /** Forget every wallet's window (tests). */
  reset(): void {
    this.recent.clear();
  }

  /** The whole route: session, then the per-wallet limit, then the body, then the upstream call. */
  async handle(req: Request, res: Response, readBody: () => Promise<BodyResult>): Promise<void> {
    const session = verifySession(bearerToken(req));
    if (!session.ok) {
      if (session.reason === 'no_secret') {
        res.status(500).json({ error: 'la sesión no está configurada en el servidor' });
        return;
      }
      res.status(401).json({
        error: session.reason === 'expired' ? 'tu sesión venció — volvé a entrar' : 'necesitás una cuenta para usar el PM',
        reason: session.reason,
      });
      return;
    }

    const limit = this.rateLimit(session.session.address);
    if (!limit.allowed) {
      const minutes = Math.ceil(limit.retryAfterSeconds / 60);
      res.setHeader('Retry-After', String(limit.retryAfterSeconds));
      res.status(429).json({
        error: `llegaste al límite de ${this.plansPerHour} planes por hora. Probá de nuevo en ${minutes} minuto${minutes === 1 ? '' : 's'}.`,
        retry_after_seconds: limit.retryAfterSeconds,
      });
      return;
    }

    const parsed = await readBody();
    if (!parsed.ok) {
      res.status(400).json({ error: 'el cuerpo no es JSON' });
      return;
    }
    const body = parsed.value as { op?: unknown; params?: unknown } | null;
    const op = String(body?.op || '');
    if (!ALLOWED.has(op)) {
      res.status(400).json({ error: `operación desconocida: ${op || '(ninguna)'}` });
      return;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PM_TIMEOUT_MS);
    try {
      const key = this.apiKey();
      const upstream = await this.chain.fetch(`${this.mcpUrl()}/v1/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(key ? { 'X-API-Key': key } : {}) },
        body: JSON.stringify({ tool: `pm-planner.${op}`, arguments: body?.params ?? {}, timeout: 280 }),
        signal: controller.signal,
      });
      const payload = (await upstream.json().catch(() => null)) as Record<string, unknown> | null;
      if (!upstream.ok) {
        const detail = (payload && (payload.error || payload.message)) || `mcp-meta respondió ${upstream.status}`;
        res.status(upstream.status).json({ error: String(detail) });
        return;
      }
      // Tool-level failures arrive as HTTP 200 with `error` in the body; passed through as they are.
      res.status(200).json(payload ?? {});
    } catch (error) {
      const aborted = error instanceof Error && error.name === 'AbortError';
      res.status(aborted ? 504 : 502).json({
        error: aborted
          ? `el agente tardó más de ${PM_TIMEOUT_MS / 1000} segundos y se canceló la espera`
          : `no se pudo hablar con mcp-meta: ${error instanceof Error ? error.message : String(error)}`,
      });
    } finally {
      clearTimeout(timer);
    }
  }
}
