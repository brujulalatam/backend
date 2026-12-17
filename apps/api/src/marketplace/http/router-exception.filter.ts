import { type ArgumentsHost, BadRequestException, Catch, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import type { Request, Response } from 'express';
import { MARKETPLACE_SETTINGS, type MarketplaceSettings } from '@/marketplace/config/settings';
import { AuthGate, FrontDoorOriginGate, SecurityHeaders } from '@/marketplace/http/middlewares';
import { PmService, readJsonBody } from '@/marketplace/pm/pm.service';

/**
 * App-wide filter for errors raised outside any controller: the JSON body
 * parser and the router's "no such route". On marketplace paths they are
 * answered the way FastAPI answered them (a 422 `json_invalid` item, a
 * `{"detail": "Not Found"}` 404), and `/api/pm` keeps the Next.js order
 * (session, rate limit, then "el cuerpo no es JSON"). Every other path, and
 * every other error, gets Nest's default handling.
 *
 * The Starlette middlewares ran before routing and before the body was
 * parsed, so the same three gates run here first: an unknown path without
 * credentials still gets the auth gate's 401, and every answer carries the
 * security headers.
 *
 * Errors thrown inside marketplace controllers never reach this filter:
 * their own `DetailExceptionFilter` answers them.
 */
export function isMarketplacePath(path: string): boolean {
  return (
    path === '/api' ||
    path.startsWith('/api/') ||
    path.startsWith('/debug/') ||
    path.startsWith('/metrics/') ||
    path === '/health' ||
    path.startsWith('/health/')
  );
}

/** FastAPI's item for a body that is not JSON. Position and message come from the JS parser, so they can differ. */
export function jsonInvalidItem(message: string): Record<string, unknown> {
  const match = /position (\d+)/.exec(message);
  const position = match ? Number(match[1]) : 0;
  const error = message.replace(/\s*in JSON at position \d+.*$/s, '').trim() || 'Expecting value';
  return { type: 'json_invalid', loc: ['body', position], msg: 'JSON decode error', input: {}, ctx: { error } };
}

@Catch()
@Injectable()
export class MarketplaceRouterFilter extends BaseExceptionFilter {
  private readonly frontDoor: FrontDoorOriginGate;
  private readonly authGate = new AuthGate();
  private readonly securityHeaders = new SecurityHeaders();

  constructor(
    private readonly pm: PmService,
    @Inject(MARKETPLACE_SETTINGS) settings: MarketplaceSettings,
  ) {
    super();
    this.frontDoor = new FrontDoorOriginGate(settings);
  }

  /** The middleware stack, outermost first; `then` runs only if every gate lets the request through. */
  private gated(req: Request, res: Response, then: () => void): void {
    this.frontDoor.use(req, res, () => this.authGate.use(req, res, () => this.securityHeaders.use(req, res, then)));
  }

  override catch(exception: unknown, host: ArgumentsHost): void {
    if (host.getType() !== 'http') {
      super.catch(exception, host);
      return;
    }
    const http = host.switchToHttp();
    const req = http.getRequest<Request>();
    const res = http.getResponse<Response>();
    const path = (req.originalUrl || req.url || '').split('?')[0] as string;
    if (!isMarketplacePath(path) || res.headersSent) {
      super.catch(exception, host);
      return;
    }
    if (exception instanceof NotFoundException && /^Cannot [A-Z]+ /.test(exception.message)) {
      this.gated(req, res, () => res.status(404).json({ detail: 'Not Found' }));
      return;
    }
    if (exception instanceof BadRequestException) {
      this.gated(req, res, () => {
        if (path === '/api/pm') {
          void this.pm.handle(req, res, () => readJsonBody(req)).catch(() => {
            if (!res.headersSent) res.status(500).type('text/plain').send('Internal Server Error');
          });
          return;
        }
        res.status(422).json({ detail: [jsonInvalidItem(exception.message)] });
      });
      return;
    }
    super.catch(exception, host);
  }
}
