import { Inject, Injectable, type NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { MARKETPLACE_SETTINGS, type MarketplaceSettings } from '@/marketplace/config/settings';

/**
 * The three Starlette middlewares of the original service, applied in the
 * same order (outermost first): Front Door origin gate, auth gate, security
 * headers. They are bound to the marketplace controllers only, so other
 * modules of this API keep their own rules.
 */

function pathOf(req: Request): string {
  return (req.originalUrl || req.url).split('?')[0] as string;
}

/** Paths reachable without any credential header. Everything else under /api/ needs one. */
export const PUBLIC_PATHS = new Set([
  '/api/auth/challenge',
  '/api/auth/challenge-tx',
  '/api/auth/session',
  // Both read a refresh token from the body (logout also a Bearer) and check it themselves.
  '/api/auth/refresh',
  '/api/auth/logout',
  '/api/auth/sep53-challenge',
  '/api/registry',
  // The public escrow view: what it returns is readable from the contract's
  // own history, and rows omit the task text and the client's wallet.
  '/api/escrows',
  // The public verifier: the attestation exists so somebody with no
  // relationship with us can check it.
  '/api/verify',
  '/api/hebbian',
  '/api/hebbian/graph',
  '/api/discover',
  '/api/hire',
  '/api/hire-team',
  '/api/debate',
  '/api/execute-a2a',
  '/api/build-payment',
  '/api/build-payment-generic',
  // Moved from the dashboard: it checks the session itself and answers with
  // its own 401 body, which the page reads.
  '/api/pm',
  // What a browser needs before anyone signs in to pay: public addresses and the network.
  '/api/payments/config',
  '/docs',
  '/openapi.json',
  '/redoc',
]);

export const PUBLIC_PREFIXES = [
  '/api/escrow/',
  '/api/agent/',
  '/api/verify/',
  // The v2 escrow: reads come from the contracts, unsigned transactions are signed by the caller's own wallet,
  // and the routes that act for a wallet (build-create, execute, the ZIP) check a session in their guard.
  '/api/v2/',
];

/** Hashes and test results of a delivery, for anyone checking it against the ledger. Never the job or the files. */
export const PUBLIC_EVIDENCE = /^\/api\/payments\/pay-[0-9a-f]{24}\/evidence$/;

@Injectable()
export class FrontDoorOriginGate implements NestMiddleware {
  constructor(@Inject(MARKETPLACE_SETTINGS) private readonly settings: MarketplaceSettings) {}

  use(req: Request, res: Response, next: NextFunction): void {
    const expected = this.settings.azureFdid;
    if (!expected || !pathOf(req).startsWith('/api/') || req.method === 'OPTIONS') {
      next();
      return;
    }
    const received = (req.header('x-azure-fdid') ?? '').trim();
    if (received !== expected) {
      res.status(403).json({
        detail: 'Requests must arrive via Front Door (FDID header missing or mismatched).',
      });
      return;
    }
    next();
  }
}

@Injectable()
export class AuthGate implements NestMiddleware {
  use(req: Request, res: Response, next: NextFunction): void {
    const path = pathOf(req);
    if (
      req.method === 'OPTIONS' ||
      !path.startsWith('/api/') ||
      PUBLIC_PATHS.has(path) ||
      (req.method === 'GET' && PUBLIC_EVIDENCE.test(path)) ||
      PUBLIC_PREFIXES.some((prefix) => path.startsWith(prefix))
    ) {
      next();
      return;
    }
    const hasWalletAuth = Boolean(req.header('x-wallet-auth'));
    const hasPaymentSig = Boolean(req.header('payment-signature'));
    const auth = req.header('authorization') ?? '';
    const hasBearer = auth.startsWith('Bearer ') && auth.length > 'Bearer '.length;
    if (!hasWalletAuth && !hasPaymentSig && !hasBearer) {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
      res.status(401).json({ detail: 'Authentication required. Connect your wallet.' });
      return;
    }
    next();
  }
}

@Injectable()
export class SecurityHeaders implements NestMiddleware {
  use(req: Request, res: Response, next: NextFunction): void {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('X-XSS-Protection', '1; mode=block');
    if (req.secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    next();
  }
}
