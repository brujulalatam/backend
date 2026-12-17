import { Inject, Injectable } from '@nestjs/common';
import type { Request } from 'express';
import { MARKETPLACE_SETTINGS, type MarketplaceSettings } from '@/marketplace/config/settings';
import { RateLimitError } from '@/marketplace/http/errors';

/**
 * In-memory fixed-window limiter, equivalent to slowapi's default
 * (`limits` FixedWindowRateLimiter on MemoryStorage): the window opens on the
 * first hit and the counter resets when it expires. Keyed per route and per
 * client address. In memory on purpose, like the original: it resets on
 * restart and is per process.
 */
const UNITS: Record<string, number> = { second: 1, minute: 60, hour: 3600, day: 86400 };

interface Window {
  count: number;
  expiresAt: number;
}

export function parseLimit(limit: string): { amount: number; seconds: number; text: string } {
  const match = /^(\d+)\s*\/\s*(second|minute|hour|day)$/.exec(limit.trim());
  if (!match) throw new Error(`unsupported rate limit '${limit}'`);
  const amount = Number(match[1]);
  const unit = match[2] as string;
  return { amount, seconds: UNITS[unit] as number, text: `${amount} per 1 ${unit}` };
}

/** Strip the IPv4-mapped prefix so `::ffff:1.2.3.4` keys the same as `1.2.3.4`. */
function normaliseIp(ip: string): string {
  return ip.startsWith('::ffff:') ? ip.slice(7) : ip;
}

/**
 * The client address used as the rate-limit key: the rightmost non-empty
 * `X-Forwarded-For` entry (the proxy in front appends the real client), else
 * the socket peer, else `unknown`. When `RATE_LIMIT_IP_HEADER` is set, that
 * header wins (for example `CF-Connecting-IP` behind Cloudflare, where the
 * rightmost X-Forwarded-For entry is the edge node, not the client).
 */
export function realIpKey(req: Request, ipHeader = ''): string {
  if (ipHeader) {
    const value = req.header(ipHeader)?.trim();
    if (value) return value;
  }
  const xff = req.header('x-forwarded-for') ?? '';
  if (xff) {
    const parts = xff
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean);
    if (parts.length) return parts[parts.length - 1] as string;
  }
  const peer = req.socket?.remoteAddress;
  return peer ? normaliseIp(peer) : 'unknown';
}

@Injectable()
export class RateLimiter {
  private readonly windows = new Map<string, Window>();

  constructor(@Inject(MARKETPLACE_SETTINGS) private readonly settings: MarketplaceSettings) {}

  /** Count one hit for `route` from this client; throws `RateLimitError` (429) past the limit. */
  hit(req: Request, route: string, limit: string): void {
    const { amount, seconds, text } = parseLimit(limit);
    const key = `${route}/${realIpKey(req, this.settings.rateLimitIpHeader)}`;
    const now = Date.now() / 1000;
    let window = this.windows.get(key);
    if (!window || window.expiresAt <= now) {
      window = { count: 0, expiresAt: now + seconds };
      this.windows.set(key, window);
    }
    if (window.count >= amount) throw new RateLimitError(text);
    window.count += 1;
    if (this.windows.size > 10_000) this.prune(now);
  }

  /** Forget every window, as `limiter.reset()` does. */
  reset(): void {
    this.windows.clear();
  }

  private prune(now: number): void {
    for (const [key, window] of this.windows) if (window.expiresAt <= now) this.windows.delete(key);
  }
}
