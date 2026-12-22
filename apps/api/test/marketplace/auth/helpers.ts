import { Controller, Get, type INestApplication, UseFilters, UseGuards } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AccessService } from '@brujula/code-review';
import { PG_POOL } from '@brujula/database';
import { type Keypair, type Transaction, TransactionBuilder } from '@stellar/stellar-sdk';
import { expect, vi } from 'vitest';
import { SESSION_TOKENS, SessionTokens } from '@/marketplace/auth/session-tokens';
import { WalletAuthService } from '@/marketplace/auth/wallet-auth.service';
import { sep53Digest } from '@/marketplace/auth/wallet-signature';
import { loadMarketplaceSettings, MARKETPLACE_SETTINGS, type MarketplaceSettings } from '@/marketplace/config/settings';
import { DetailExceptionFilter } from '@/marketplace/http/detail-exception.filter';
import { X402Gate, X402Guard } from '@/marketplace/http/guards';
import { StellarChain } from '@/marketplace/stellar/chain';
import { EscrowClient } from '@/marketplace/stellar/escrow';
import { Orchestrator } from '@/marketplace/stellar/orchestrator';
import { TaskRecords } from '@/marketplace/store/task-records';
import { TaskStore } from '@/marketplace/store/task-store';
import { EscrowPayments } from '@/marketplace/x402/escrow-payments';
import { Estimates } from '@/marketplace/x402/estimates';
import { X402Service } from '@/marketplace/x402/x402.service';
import { FakeAccess, BASE_ENV, FakeChain, type Harness } from '@test/marketplace/support/app';
import { memPool } from '@test/marketplace/support/db';

/**
 * Helpers shared by the auth / x402 ports: SEP-53 signing, the signed
 * challenge-transaction flow, a stand-alone `X402Service` on a fake chain,
 * and the tiny `/free` + `/paid` app test_x402_middleware.py built around
 * `x402_gate`.
 */

/**
 * What a wallet's `signMessage` does: sign the SEP-53 digest of `message`.
 * `Keypair.sign` returns a plain `Uint8Array` at runtime, hence the `Buffer.from`.
 */
export function sep53Sign(keypair: Keypair, message: string): Buffer {
  return Buffer.from(keypair.sign(sep53Digest(message)));
}

/** An `X-Wallet-Auth` header value carrying a signed challenge transaction (Format 2). */
export function signedXdrAuthHeader(publicKey: string, challenge: string, signedXdr: string): string {
  return Buffer.from(JSON.stringify({ publicKey, challenge, signedXdr })).toString('base64');
}

/**
 * `GET /api/auth/challenge-tx?public_key=...` and sign the returned
 * transaction with `signer`. The account behind `publicKey` is reported as
 * missing by the RPC (a fresh, unfunded key), so the server falls back to a
 * sequence-0 source account, as it did against testnet.
 */
export async function signChallengeTx(
  h: Harness,
  signer: Keypair,
  publicKey: string = signer.publicKey(),
): Promise<{ challenge: string; signedXdr: string }> {
  h.chain.rpcStub.getAccount.mockRejectedValue(new Error('Account not found'));
  const resp = await h.request(`/api/auth/challenge-tx?public_key=${publicKey}`);
  expect(resp.status).toBe(200);
  const body = (await resp.json()) as { challenge: string; unsigned_xdr: string };
  const tx = TransactionBuilder.fromXDR(body.unsigned_xdr, h.settings.stellar.passphrase) as Transaction;
  tx.sign(signer);
  return { challenge: body.challenge, signedXdr: tx.toXDR() };
}

/** A stand-alone `X402Service` on a fake chain and an in-memory store, for unit-level tests. */
export function x402Unit(env: Record<string, string | undefined> = {}): {
  settings: MarketplaceSettings;
  chain: FakeChain;
  store: TaskStore;
  x402: X402Service;
} {
  const settings = loadMarketplaceSettings({ ...BASE_ENV, ...env });
  const chain = new FakeChain(settings);
  const store = new TaskStore(memPool());
  return { settings, chain, store, x402: new X402Service(chain, store, settings) };
}

@Controller()
@UseFilters(DetailExceptionFilter)
class PaidController {
  @Get('free')
  free(): Record<string, unknown> {
    return { status: 'ok' };
  }

  @Get('paid')
  @UseGuards(X402Guard)
  @X402Gate({ price: '0.01' })
  paid(): Record<string, unknown> {
    return { data: 'premium content' };
  }
}

export interface PaidApp {
  app: INestApplication;
  settings: MarketplaceSettings;
  x402: X402Service;
  request: (path: string, init?: RequestInit) => Promise<Response>;
  /** A session JWT for `publicKey`: a paid request must come from the paying wallet. */
  bearer: (publicKey: string) => string;
  close: () => Promise<void>;
}

/**
 * The app test_x402_middleware.py declared: `GET /free` and `GET /paid`
 * behind the x402 gate at 0.01 USDC. `pay_to` is the configured escrow
 * contract, so `X402_ESCROW_CONTRACT` plays the role of the original's
 * `pay_to="GXXXXFAKEADDRESS"`.
 */
export async function createPaidApp(env: Record<string, string | undefined> = {}): Promise<PaidApp> {
  const settings = loadMarketplaceSettings({ ...BASE_ENV, X402_ESCROW_CONTRACT: 'GXXXXFAKEADDRESS', ...env });
  const chain = new FakeChain(settings);
  const moduleRef = await Test.createTestingModule({
    controllers: [PaidController],
    providers: [
      { provide: MARKETPLACE_SETTINGS, useValue: settings },
      { provide: StellarChain, useValue: chain },
      { provide: PG_POOL, useValue: memPool() },
      // No route here has an estimator, so the gate never calls it.
      { provide: Estimates, useValue: {} },
      { provide: SESSION_TOKENS, useValue: new SessionTokens('x402-middleware-test-secret-0123456789abcdef') },
      { provide: AccessService, useValue: new FakeAccess() },
      TaskStore,
      TaskRecords,
      EscrowClient,
      Orchestrator,
      EscrowPayments,
      WalletAuthService,
      X402Service,
      X402Guard,
    ],
  }).compile();
  const app = moduleRef.createNestApplication({ logger: false });
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address() as { port: number };
  const url = `http://127.0.0.1:${address.port}`;
  return {
    app,
    settings,
    x402: app.get(X402Service),
    request: (path, init) => globalThis.fetch(`${url}${path}`, init),
    bearer: (publicKey) => app.get<SessionTokens>(SESSION_TOKENS).issue(publicKey).token,
    close: async () => {
      await app.close();
      vi.restoreAllMocks();
    },
  };
}

/** Base64 of a JSON value, as a `PAYMENT-SIGNATURE` header carries it. */
export function b64json(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64');
}
