import { promises as dns } from 'node:dns';
import { isIP } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { goMarshal } from '@/common/go-json';
import { discardLogger, type Logger } from '@/common/logger';
import { goQuote } from '@/registry/manifest';
import { taskToJSON, type Task } from '@/a2a/types';

/** Webhook configuration for one task. JSON keys match the Go tags. */
export interface PushConfig {
  url: string;
  token?: string;
}

/** Push behaviour. Durations in milliseconds. */
export interface PushNotifierConfig {
  maxRetries: number;
  baseDelay: number;
  maxDelay: number;
  /** Per-request timeout. */
  timeout: number;
}

export function defaultPushNotifierConfig(): PushNotifierConfig {
  return { maxRetries: 3, baseDelay: 500, maxDelay: 10_000, timeout: 10_000 };
}

/** Resolves a host name to IP strings (Go: net.LookupHost). Injectable so tests need no DNS. */
export type HostResolver = (host: string) => Promise<string[]>;

export const defaultHostResolver: HostResolver = async (host) => {
  if (isIP(host)) return [host];
  const addrs = await dns.lookup(host, { all: true });
  return addrs.map((a) => a.address);
};

/** IP ranges webhooks must not target. */
const PRIVATE_V4: Array<[number, number]> = [
  ['127.0.0.0', 8],
  ['10.0.0.0', 8],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['169.254.0.0', 16],
].map(([ip, bits]) => [ipv4ToInt(ip as string), bits as number]);

function ipv4ToInt(ip: string): number {
  return ip.split('.').reduce((acc, octet) => ((acc << 8) | Number(octet)) >>> 0, 0);
}

function isPrivateIP(ip: string): boolean {
  let v4 = ip;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) v4 = mapped[1];
  if (isIP(v4) === 4) {
    const n = ipv4ToInt(v4);
    return PRIVATE_V4.some(([base, bits]) => {
      const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
      return (n & mask) >>> 0 === (base & mask) >>> 0;
    });
  }
  if (isIP(ip) === 6) return expandIPv6(ip) === '0000:0000:0000:0000:0000:0000:0000:0001';
  return false;
}

function expandIPv6(ip: string): string {
  const [head, tail = ''] = ip.split('::');
  const h = head ? head.split(':') : [];
  const t = ip.includes('::') ? (tail ? tail.split(':') : []) : [];
  const fill = ip.includes('::') ? new Array<string>(8 - h.length - t.length).fill('0') : [];
  return [...h, ...fill, ...t].map((g) => g.padStart(4, '0').toLowerCase()).join(':');
}

/**
 * Ensures a URL is safe as a webhook target: only http/https, and no destination that resolves to a private or
 * internal IP (SSRF guard). Async because the host lookup is.
 */
export async function validateWebhookURL(rawURL: string, resolve: HostResolver = defaultHostResolver): Promise<void> {
  let u: URL;
  try {
    u = new URL(rawURL);
  } catch (err) {
    // Go's url.Parse accepts scheme-less references and then fails the scheme check.
    if (!/^[A-Za-z][A-Za-z0-9+.-]*:/.test(rawURL)) {
      throw new Error(`webhook URL scheme "" not allowed; only http and https are permitted`, { cause: err });
    }
    throw new Error(`invalid webhook URL: ${(err as Error).message}`, { cause: err });
  }
  const scheme = u.protocol.replace(/:$/, '');
  if (scheme !== 'http' && scheme !== 'https') {
    throw new Error(`webhook URL scheme ${goQuote(scheme)} not allowed; only http and https are permitted`);
  }
  const host = u.hostname.replace(/^\[(.*)\]$/, '$1');
  if (host === '') throw new Error('webhook URL has no hostname');
  let ips: string[];
  try {
    ips = await resolve(host);
  } catch (err) {
    throw new Error(`webhook URL host lookup failed: ${(err as Error).message}`, { cause: err });
  }
  for (const ip of ips) {
    if (!isIP(ip)) continue;
    if (isPrivateIP(ip)) throw new Error(`webhook URL resolves to private/internal IP ${ip} (blocked)`);
  }
}

export interface PushNotifierOptions {
  resolveHost?: HostResolver;
  fetch?: typeof fetch;
}

/**
 * Delivers webhook notifications when tasks reach terminal states (Go: a2a.PushNotifier). Like in Go, it is not wired
 * into the server.
 */
export class PushNotifier {
  private readonly configs = new Map<string, PushConfig>();
  private readonly logger: Logger;
  private readonly resolveHost: HostResolver;
  private readonly fetchImpl: typeof fetch;

  constructor(
    private readonly cfg: PushNotifierConfig,
    logger?: Logger | null,
    options: PushNotifierOptions = {},
  ) {
    this.logger = logger ?? discardLogger();
    this.resolveHost = options.resolveHost ?? defaultHostResolver;
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
  }

  /** Registers a webhook for a task after the SSRF checks. */
  async setConfig(taskID: string, cfg: PushConfig | null | undefined): Promise<void> {
    if (!cfg || cfg.url === '') throw new Error('push notifier: webhook url is required');
    try {
      await validateWebhookURL(cfg.url, this.resolveHost);
    } catch (err) {
      throw new Error(`push notifier: ${(err as Error).message}`, { cause: err });
    }
    this.configs.set(taskID, cfg);
  }

  /** Stores a config without validation (tests pointing at a local server; Go's setConfigDirect). */
  setConfigUnchecked(taskID: string, cfg: PushConfig): void {
    this.configs.set(taskID, cfg);
  }

  getConfig(taskID: string): PushConfig | undefined {
    return this.configs.get(taskID);
  }

  deleteConfig(taskID: string): void {
    this.configs.delete(taskID);
  }

  /** POSTs the task to its webhook, retrying with exponential backoff and full jitter. No config = no-op. */
  async notify(taskID: string, task: Task): Promise<void> {
    const cfg = this.configs.get(taskID);
    if (!cfg) return;
    const payload = goMarshal(taskToJSON(task));
    let lastErr: Error | undefined;
    for (let attempt = 0; attempt < this.cfg.maxRetries + 1; attempt++) {
      if (attempt > 0) {
        await delay(this.backoff(attempt));
        this.logger.info('push notification retry', { task_id: taskID, attempt, url: cfg.url });
      }
      try {
        await this.send(cfg, payload);
        this.logger.info('push notification delivered', { task_id: taskID, url: cfg.url });
        return;
      } catch (err) {
        lastErr = err as Error;
      }
      this.logger.warn('push notification failed', { task_id: taskID, attempt, url: cfg.url, error: lastErr.message });
    }
    this.logger.error('push notification exhausted retries', { task_id: taskID, url: cfg.url, error: lastErr?.message });
    throw new Error(`push notifier: exhausted ${this.cfg.maxRetries} retries: ${lastErr?.message}`);
  }

  private async send(cfg: PushConfig, payload: string): Promise<void> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (cfg.token) headers.Authorization = `Bearer ${cfg.token}`;
    // Go builds the request on context.WithTimeout(timeout): a zero timeout is already expired.
    const signal = this.cfg.timeout > 0 ? AbortSignal.timeout(this.cfg.timeout) : AbortSignal.abort();
    let res: Response;
    try {
      res = await this.fetchImpl(cfg.url, { method: 'POST', headers, body: payload, signal });
    } catch (err) {
      throw new Error(`post webhook: Post ${goQuote(cfg.url)}: ${describeFetchError(err)}`, { cause: err });
    }
    await res.body?.cancel().catch(() => undefined);
    if (res.status >= 200 && res.status < 300) return;
    throw new Error(`webhook returned status ${res.status}`);
  }

  /** baseDelay doubled per attempt, capped at maxDelay, then full jitter in [0, delay). */
  backoff(attempt: number): number {
    let d = this.cfg.baseDelay;
    for (let i = 0; i < attempt; i++) {
      d *= 2;
      if (d > this.cfg.maxDelay) {
        d = this.cfg.maxDelay;
        break;
      }
    }
    return d > 0 ? Math.floor(Math.random() * d) : d;
  }
}

function describeFetchError(err: unknown): string {
  const e = err as Error & { cause?: Error & { code?: string } };
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError') return 'context deadline exceeded';
  if (e?.cause?.message) return e.cause.message;
  return e?.message ?? String(err);
}
