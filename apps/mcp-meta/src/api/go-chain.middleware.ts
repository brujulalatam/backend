import type { IncomingMessage, ServerResponse } from 'node:http';
import { Injectable, type NestMiddleware } from '@nestjs/common';
import { ApiCore } from '@/api/api-core';
import { getTenant, withLlmKey, withTenant } from '@/api/auth';
import { goNotFound } from '@/api/go-mux.filter';
import { clientIp, header, initRequestState, rawPath, remoteAddr, requestContext, setRequestContext, urlPath } from '@/api/http';
import { cleanPath } from '@/api/routes';
import { formatGoDuration, writeError } from '@/common/go-json';
import { contextLogger, newCorrelationId, withCorrelationId } from '@/correlation/correlation';

/** Go's WriteTimeout: a response still open after this long has its connection closed. */
export const WRITE_TIMEOUT_MS = 600_000;

export function skipMiddleware(path: string): boolean {
  return path === '/health' || path === '/ready' || path === '/.well-known/agent-card.json';
}

export function isPaidOnlyPath(path: string): boolean {
  return path.startsWith('/v1/marketplace/deploy');
}

/** Drops ASCII control characters, as the Go strings.Map did for X-LLM-Key. */
export function sanitizeLlmKey(key: string): string {
  let out = '';
  for (const ch of key) {
    const code = ch.codePointAt(0)!;
    if (code < 32 || code === 127) continue;
    out += ch;
  }
  return out;
}

/**
 * The Go middleware chain, outermost first: recovery → CORS → auth → rate limit → correlation → scope → logging, then
 * the routes.
 */
@Injectable()
export class GoChainMiddleware implements NestMiddleware {
  constructor(private readonly core: ApiCore) {}

  use(req: IncomingMessage, res: ServerResponse, next: (err?: unknown) => void): void {
    initRequestState(req, res, this.core.trustProxy);
    const timer = setTimeout(() => res.destroy(), WRITE_TIMEOUT_MS);
    timer.unref();
    res.once('close', () => clearTimeout(timer));
    this.run(req, res, next).catch((err: unknown) => this.recover(req, res, err));
  }

  recover(req: IncomingMessage, res: ServerResponse, err: unknown): void {
    this.core.logger.error('panic recovered', { error: err instanceof Error ? err.message : String(err), path: urlPath(req) });
    if (!res.headersSent) writeError(res, 500, 'internal server error');
    else res.destroy();
  }

  private async run(req: IncomingMessage, res: ServerResponse, next: (err?: unknown) => void): Promise<void> {
    const core = this.core;
    const path = urlPath(req);

    // CORS
    const origin = header(req, 'Origin');
    if (origin !== '' && core.allowedOrigins.has(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-API-Key');
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Max-Age', '86400');
    }
    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }

    // Auth
    if (!skipMiddleware(path)) {
      const ip = clientIp(req);
      if (path === '/metrics') {
        if (ip !== '127.0.0.1' && ip !== '::1') {
          writeError(res, 403, 'metrics only available from localhost');
          return;
        }
      } else {
        if (core.failTracker.isBlocked(ip)) {
          res.setHeader('Retry-After', '900');
          writeError(res, 429, 'too many failed auth attempts');
          return;
        }
        let tenant;
        try {
          tenant = await core.auth.authenticate(req);
        } catch (err) {
          core.failTracker.recordFailure(ip);
          writeError(res, 401, 'unauthorized: ' + (err as Error).message);
          return;
        }
        let ctx = requestContext(req);
        if (tenant) ctx = withTenant(ctx, tenant);
        const llmKey = header(req, 'X-LLM-Key');
        if (llmKey !== '') {
          const sanitized = sanitizeLlmKey(llmKey);
          if (sanitized !== '') ctx = withLlmKey(ctx, sanitized);
        }
        setRequestContext(req, ctx);
        res.setHeader('Cache-Control', 'no-store');
      }
    }

    // Rate limit
    if (core.rateLimiter && !skipMiddleware(path)) {
      const tenantId = getTenant(requestContext(req))?.id ?? 'anonymous';
      const [allowed, retryAfterMs] = core.rateLimiter.allow(tenantId, path);
      if (!allowed) {
        res.setHeader('Retry-After', String(Math.trunc(retryAfterMs / 1000)));
        writeError(res, 429, 'rate limit exceeded');
        return;
      }
    }

    // Correlation
    let id = header(req, 'X-Request-ID');
    if (id === '') id = newCorrelationId();
    setRequestContext(req, withCorrelationId(requestContext(req), id));
    res.setHeader('X-Request-ID', id);

    // Scope
    if (!skipMiddleware(path) && isPaidOnlyPath(path)) {
      const tenant = getTenant(requestContext(req));
      if (tenant && tenant.tier === 'free') {
        writeError(res, 403, 'deploy requires a paid API key');
        return;
      }
    }

    // Logging
    const start = performance.now();
    res.once('close', () => {
      contextLogger(requestContext(req), core.logger).info('http request', {
        method: req.method,
        path,
        status: res.statusCode,
        duration: formatGoDuration(performance.now() - start),
        remote: remoteAddr(req),
      });
    });
    // Go's mux redirects unclean paths before matching; Express would match some of them ("/v1/tools/./x").
    if (cleanPath(rawPath(req)) !== rawPath(req)) {
      goNotFound(req, res);
      return;
    }
    next();
  }
}
