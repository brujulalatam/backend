import { Inject, Injectable } from '@nestjs/common';
import type { Request } from 'express';
import { ApiError } from '@/answers/api-error';
import { API_OPTIONS, type ApiOptions } from '@/options';

const UNITS: Record<string, number> = { second: 1, minute: 60, hour: 3600, day: 86_400 };
const MAX_WINDOWS = 10_000;

interface Window {
  count: number;
  expiresAt: number;
}

export function parseLimit(limit: string): { amount: number; seconds: number } {
  const match = /^(\d+)\/(second|minute|hour|day)$/.exec(limit);
  if (!match) throw new Error(`Unsupported rate limit '${limit}'`);
  return { amount: Number(match[1]), seconds: UNITS[match[2]!]! };
}

/**
 * How many times each address called each operation, in windows that open on the first call. In memory: it is
 * per process and starts over on a restart. With several processes it would have to move to Postgres.
 */
@Injectable()
export class RateLimiter {
  private readonly windows = new Map<string, Window>();

  constructor(@Inject(API_OPTIONS) private readonly options: ApiOptions) {}

  /** Counts a call; refuses with 429 past the limit. */
  hit(request: Request, operation: string, limit: string): void {
    const { amount, seconds } = parseLimit(limit);
    const now = Date.now() / 1000;
    const key = `${operation}/${this.address(request)}`;
    const open = this.windows.get(key);
    const window = open && open.expiresAt > now ? open : { count: 0, expiresAt: now + seconds };
    if (window.count >= amount) throw new ApiError('too_many_requests', { retryAfter: Math.max(1, Math.ceil(window.expiresAt - now)) });
    window.count += 1;
    this.windows.set(key, window);
    if (this.windows.size > MAX_WINDOWS) this.prune(now);
  }

  /**
   * The caller's address: the header the proxy in front always overwrites (`RATE_LIMIT_IP_HEADER`), else the
   * socket. A forwarded header nobody overwrites is never read: a client can write anything in it.
   */
  address(request: Request): string {
    const header = this.options.clientIpHeader ? request.header(this.options.clientIpHeader)?.trim() : '';
    return header || request.socket?.remoteAddress?.replace(/^::ffff:/, '') || 'unknown';
  }

  /** Forget everything (tests). */
  reset(): void {
    this.windows.clear();
  }

  private prune(now: number): void {
    for (const [key, window] of this.windows) if (window.expiresAt <= now) this.windows.delete(key);
    // Still full of open windows: drop the oldest rather than grow without bound.
    while (this.windows.size > MAX_WINDOWS) this.windows.delete(this.windows.keys().next().value!);
  }
}
