import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Context } from '@/common/context';

/** An authenticated API consumer (Go: api.Tenant). */
export interface Tenant {
  id: string;
  name: string;
  /** "free", "paid", "pro", "enterprise". */
  tier: string;
  quotas?: Record<string, number>;
  metadata?: Record<string, string>;
  createdAt?: Date;
}

const tenantKey = Symbol('tenant');
const llmKeyKey = Symbol('llmKey');

export function withTenant(ctx: Context, tenant: Tenant): Context {
  return ctx.withValue(tenantKey, tenant);
}

export function getTenant(ctx: Context): Tenant | undefined {
  return ctx.value<Tenant>(tenantKey);
}

/** The caller's own LLM key from X-LLM-Key (stored, not read anywhere yet, as in Go). */
export function withLlmKey(ctx: Context, key: string): Context {
  return ctx.withValue(llmKeyKey, key);
}

export function getLlmKey(ctx: Context): string {
  return ctx.value<string>(llmKeyKey) ?? '';
}

export interface Authenticator {
  /** Resolves the tenant or throws an Error whose message follows "unauthorized: ". */
  authenticate(req: IncomingMessage): Promise<Tenant | undefined>;
}

export class NoOpAuthenticator implements Authenticator {
  async authenticate(): Promise<Tenant> {
    return { id: 'anonymous', name: 'Anonymous', tier: 'free' };
  }
}

function header(req: IncomingMessage, name: string): string {
  const v = req.headers[name.toLowerCase()];
  if (Array.isArray(v)) return v[0] ?? '';
  return v ?? '';
}

/** Go's subtle.ConstantTimeCompare: different lengths never match. */
function constantTimeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

/** API keys from a header (default X-API-Key) or "Authorization: Bearer <key>". */
export class KeyAuthenticator implements Authenticator {
  private readonly keys = new Map<string, Tenant>();
  private readonly header: string;

  constructor(headerName = 'X-API-Key') {
    this.header = headerName === '' ? 'X-API-Key' : headerName;
  }

  registerKey(apiKey: string, tenant: Tenant): void {
    this.keys.set(apiKey, tenant);
  }

  getTenantById(tenantID: string): Tenant | undefined {
    for (const tenant of this.keys.values()) if (tenant.id === tenantID) return tenant;
    return undefined;
  }

  revokeKey(apiKey: string): void {
    this.keys.delete(apiKey);
  }

  async authenticate(req: IncomingMessage): Promise<Tenant> {
    let apiKey = header(req, this.header);
    if (apiKey === '') {
      const auth = header(req, 'Authorization');
      if (auth.startsWith('Bearer ')) apiKey = auth.slice('Bearer '.length);
    }
    if (apiKey === '') throw new Error('missing API key');
    let match: Tenant | undefined;
    for (const [key, tenant] of this.keys) {
      if (constantTimeEqual(key, apiKey) && !match) match = tenant;
    }
    if (!match) throw new Error('invalid API key');
    return match;
  }
}

export interface RateLimiter {
  /** [allowed, retryAfterMs]. */
  allow(tenantID: string, path: string): [boolean, number];
}

export class NoOpRateLimiter implements RateLimiter {
  allow(): [boolean, number] {
    return [true, 0];
  }
}

interface Bucket {
  tokens: number;
  lastUpdate: number;
}

/** Per tenant+path token bucket (Go: TokenBucketLimiter). */
export class TokenBucketLimiter implements RateLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private readonly timer: NodeJS.Timeout;

  constructor(
    readonly rate: number,
    readonly burst: number,
    private readonly cleanupMs = 10 * 60_000,
    private readonly now: () => number = Date.now,
  ) {
    this.timer = setInterval(() => this.cleanup(), this.cleanupMs);
    this.timer.unref();
  }

  allow(tenantID: string, path: string): [boolean, number] {
    const key = tenantID + ':' + path;
    let b = this.buckets.get(key);
    if (!b) {
      b = { tokens: this.burst, lastUpdate: this.now() };
      this.buckets.set(key, b);
    }
    const now = this.now();
    const elapsed = (now - b.lastUpdate) / 1000;
    b.tokens = Math.min(this.burst, b.tokens + elapsed * this.rate);
    b.lastUpdate = now;
    if (b.tokens >= 1) {
      b.tokens--;
      return [true, 0];
    }
    return [false, Math.trunc(((1 - b.tokens) / this.rate) * 1000)];
  }

  cleanup(): void {
    const threshold = this.now() - this.cleanupMs;
    for (const [key, b] of this.buckets) if (b.lastUpdate < threshold) this.buckets.delete(key);
  }

  stop(): void {
    clearInterval(this.timer);
  }
}

export interface TierConfig {
  /** Requests per second. */
  rate: number;
  burst: number;
}

/** Picks a token bucket by tenant tier; unknown tiers share a 10 req/s, burst 20 default. */
export class TieredRateLimiter implements RateLimiter {
  private readonly limiters = new Map<string, TokenBucketLimiter>();
  private readonly defaults = new TokenBucketLimiter(10, 20);

  constructor(
    tiers: Record<string, TierConfig>,
    private readonly getTier?: (tenantID: string) => string,
  ) {
    for (const [tier, cfg] of Object.entries(tiers)) this.limiters.set(tier, new TokenBucketLimiter(cfg.rate, cfg.burst));
  }

  allow(tenantID: string, path: string): [boolean, number] {
    const tier = this.getTier ? this.getTier(tenantID) : 'free';
    const limiter = this.limiters.get(tier) ?? this.defaults;
    return limiter.allow(tenantID, path);
  }

  stop(): void {
    for (const l of this.limiters.values()) l.stop();
    this.defaults.stop();
  }
}

/** Blocks an IP after maxFails failed authentications inside the window (Go: authFailTracker). */
export class AuthFailTracker {
  private readonly failures = new Map<string, number[]>();
  private readonly timer: NodeJS.Timeout;

  constructor(
    private readonly maxFails: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {
    this.timer = setInterval(() => this.cleanup(), 5 * 60_000);
    this.timer.unref();
  }

  isBlocked(ip: string): boolean {
    const fails = this.failures.get(ip) ?? [];
    if (fails.length < this.maxFails) return false;
    const cutoff = this.now() - this.windowMs;
    return fails.filter((ts) => ts > cutoff).length >= this.maxFails;
  }

  recordFailure(ip: string): void {
    const now = this.now();
    const cutoff = now - this.windowMs;
    const filtered = (this.failures.get(ip) ?? []).filter((ts) => ts > cutoff);
    filtered.push(now);
    this.failures.set(ip, filtered);
  }

  cleanup(): void {
    const cutoff = this.now() - this.windowMs;
    for (const [ip, fails] of this.failures) {
      const filtered = fails.filter((ts) => ts > cutoff);
      if (filtered.length === 0) this.failures.delete(ip);
      else this.failures.set(ip, filtered);
    }
  }

  stop(): void {
    clearInterval(this.timer);
  }
}

/** "ephemeral" tenant key printed when no auth is configured. */
export function ephemeralTenant(): Tenant {
  return { id: 'ephemeral', name: 'Ephemeral', tier: 'paid' };
}
