import { Controller, Get, HttpCode, Inject, Logger, Post, Query, Req, UseFilters, UseGuards } from '@nestjs/common';
import {
  Account,
  Asset,
  Keypair,
  Memo,
  Operation,
  rpc,
  scValToNative,
  StrKey,
  TransactionBuilder,
} from '@stellar/stellar-sdk';
import type { Request } from 'express';
import { errorWithType, nowSeconds, pyHead, pyStrip } from '@/marketplace/common/py';
import { MARKETPLACE_SETTINGS, type MarketplaceSettings } from '@/marketplace/config/settings';
import { CHALLENGE_TTL_SECONDS } from '@/marketplace/auth/challenges';
import {
  RENEWAL_CLAIM_PREFIX,
  type Renewal,
  SESSION_TOKENS,
  SessionTokenError,
  type SessionTokens,
} from '@/marketplace/auth/session-tokens';
import { WalletAuthService } from '@/marketplace/auth/wallet-auth.service';
import { DetailExceptionFilter } from '@/marketplace/http/detail-exception.filter';
import { HttpError } from '@/marketplace/http/errors';
import { WalletAuthGuard } from '@/marketplace/http/guards';
import { RateLimiter } from '@/marketplace/http/rate-limiter';
import { authWallet } from '@/marketplace/http/request-context';
import { validateBody } from '@/marketplace/http/validation';
import { StellarChain } from '@/marketplace/stellar/chain';
import { StellarAccounts } from '@/marketplace/stellar/identity';
import { Orchestrator } from '@/marketplace/stellar/orchestrator';
import { ScVal, simulateRead, simulationError } from '@/marketplace/stellar/soroban';
import { TaskStore } from '@/marketplace/store/task-store';

/**
 * Wallet sign-in (challenges and the session JWT), the profile, Friendbot
 * funding and the testnet wallet preparation (USDC trustline and mint).
 */
const SessionTokenSchema = {
  publicKey: { type: 'str' },
  challenge: { type: 'str', default: '' },
  /** A SEP-53 sign-in message from `/api/auth/sep53-challenge`, signed as is. */
  message: { type: 'str', default: '' },
  signature: { type: 'str', default: '' },
  signedXdr: { type: 'str', default: '' },
} as const;

const ProfileSchema = {
  display_name: { type: 'str', default: '' },
  email: { type: 'str', default: '' },
} as const;

const PublicKeySchema = { public_key: { type: 'str' } } as const;

const DUMMY_ACCOUNT = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
/** 1000 test USDC, in stroops. */
const MINT_STROOPS = 10_000_000_000;

/** A Python int for JSON: exact when it fits a double, a string otherwise. */
function jsonInt(value: bigint): number | string {
  return value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= BigInt(Number.MIN_SAFE_INTEGER)
    ? Number(value)
    : value.toString();
}

function profileResponse(account: Record<string, unknown> | null, wallet: string): Record<string, unknown> {
  if (!account) {
    return { wallet_address: wallet, display_name: '', email: '', role: 'client', registered: false };
  }
  return {
    wallet_address: account.wallet_address,
    display_name: account.display_name || '',
    email: account.email || '',
    role: account.role || 'client',
    registered: true,
    created_at: account.created_at ?? null,
  };
}

/** Python `str.strip()[:n]`. */
function stripHead(text: string, n: number): string {
  return pyHead(pyStrip(text), n);
}

@Controller('api')
@UseFilters(DetailExceptionFilter)
export class AccountController {
  private readonly logger = new Logger('marketplace');

  constructor(
    private readonly walletAuth: WalletAuthService,
    private readonly store: TaskStore,
    private readonly chain: StellarChain,
    private readonly accounts: StellarAccounts,
    private readonly orchestrator: Orchestrator,
    private readonly limiter: RateLimiter,
    @Inject(SESSION_TOKENS) private readonly tokens: SessionTokens,
    @Inject(MARKETPLACE_SETTINGS) private readonly settings: MarketplaceSettings,
  ) {}

  /**
   * A SEP-53 sign-in message for `public_key`, naming the audience it signs in to (the `audience` parameter, or
   * the request's Origin), this network, a nonce and a five-minute expiry. Sign it with the wallet's
   * `signMessage` and send it to `POST /api/auth/session` as `{ publicKey, message, signature }`.
   */
  @Get('auth/sep53-challenge')
  sep53Challenge(
    @Query('public_key') publicKeyParam: unknown,
    @Query('audience') audienceParam: unknown,
    @Req() req: Request,
  ): Record<string, unknown> {
    const publicKey = typeof publicKeyParam === 'string' ? publicKeyParam.trim() : '';
    if (!StrKey.isValidEd25519PublicKey(publicKey)) throw new HttpError(400, 'public_key must be a G... address');
    const requested = typeof audienceParam === 'string' && audienceParam ? audienceParam : (req.header('origin') ?? '');
    const audience = requested.trim().replace(/\/+$/, '');
    if (!this.settings.escrowV2.authAudiences.includes(audience)) {
      throw new HttpError(400, `audience must be one of: ${this.settings.escrowV2.authAudiences.join(', ')}`);
    }
    const { message, fields } = this.walletAuth.signIn.issue(publicKey, audience, this.settings.stellar.network);
    return {
      message,
      nonce: fields.nonce,
      audience,
      network: fields.network,
      issued_at: fields.issuedAt,
      expires_at: fields.expiresAt,
      expires_in: fields.expiresAt - fields.issuedAt,
    };
  }

  @Get('auth/challenge')
  challenge(): Record<string, unknown> {
    return { challenge: this.walletAuth.challenges.issue('', 'message'), expires_in: CHALLENGE_TTL_SECONDS };
  }

  /** The challenge as an unsigned transaction (memo + `manage_data`), for wallets that only sign transactions. */
  @Get('auth/challenge-tx')
  async challengeTx(@Query('public_key') publicKeyParam: unknown): Promise<Record<string, unknown>> {
    const publicKey =
      publicKeyParam === undefined ? '' : Array.isArray(publicKeyParam) ? String(publicKeyParam.at(-1)) : String(publicKeyParam);
    const validKey = Boolean(publicKey && publicKey.startsWith('G') && publicKey.length === 56);
    // 28 characters: the memo text limit. Bound to the key it was asked for.
    const nonce = this.walletAuth.challenges.issue(validKey ? publicKey : '', 'memo');
    let source: Account;
    if (validKey) {
      try {
        source = await this.chain.rpc().getAccount(publicKey);
      } catch {
        source = new Account(publicKey, '0');
      }
    } else {
      source = new Account(DUMMY_ACCOUNT, '0');
    }
    const tx = new TransactionBuilder(source, { fee: '100', networkPassphrase: this.settings.stellar.passphrase })
      .addOperation(Operation.manageData({ name: 'auth_challenge', value: nonce }))
      .addMemo(Memo.text(nonce))
      .setTimeout(300)
      .build();
    return { challenge: nonce, unsigned_xdr: tx.toXDR(), expires_in: CHALLENGE_TTL_SECONDS };
  }

  /** Exchange a signed challenge for a session JWT. */
  // FastAPI answered 200 for every POST; Nest defaults to 201.
  @Post('auth/session')
  @HttpCode(200)
  async session(@Req() req: Request): Promise<Record<string, unknown>> {
    const body = validateBody(SessionTokenSchema, req.body);
    this.limiter.hit(req, 'auth/session', '30/hour');
    if (body.message) {
      await this.walletAuth.validateSignInMessage(body.publicKey, body.message, body.signature);
    } else {
      await this.walletAuth.validateSignedChallenge(body.publicKey, body.challenge, body.signature, body.signedXdr);
      await this.store.claimNonce(`auth-challenge-2-${body.challenge}`);
    }
    const { token, expiresIn } = this.tokens.issue(body.publicKey);
    return { token, expires_in: expiresIn, token_type: 'Bearer' };
  }

  /**
   * Renew a session without a new signature: `Authorization: Bearer <token>` (expired or not) while the
   * sign-in is younger than `SESSION_MAX_AGE_SECONDS` (7 days by default). The new token keeps the
   * sign-in time, so renewing never stretches a session past that limit, and each token renews once.
   */
  @Post('auth/refresh')
  @HttpCode(200)
  async refresh(@Req() req: Request): Promise<Record<string, unknown>> {
    const header = req.header('authorization') ?? '';
    if (!header.startsWith('Bearer ')) throw new HttpError(401, 'Authentication required. Use Authorization: Bearer <token>.');
    let renewal: Renewal;
    try {
      renewal = this.tokens.renewal(header.slice(7).trim());
    } catch (error) {
      if (error instanceof SessionTokenError && error.expired) throw new HttpError(401, 'Session token expired. Sign in again.');
      throw new HttpError(401, 'Invalid session token.');
    }
    // Each token is renewed once: a copy used again (or one signed out) is refused, so a stolen token
    // cannot keep a second session going next to its owner's.
    if (!(await this.store.claimNonce(`${RENEWAL_CLAIM_PREFIX}${renewal.jti}`))) {
      throw new HttpError(401, 'This session token was already renewed or signed out. Sign in again.');
    }
    const { token, expiresIn } = this.tokens.issue(renewal.publicKey, renewal.ttlSeconds, renewal.authTime);
    return { token, expires_in: expiresIn, token_type: 'Bearer' };
  }

  /**
   * Sign out: the token can no longer be renewed (it still works until it expires, at most
   * `SESSION_TOKEN_TTL_SECONDS`). Answers 204 for any token, so it says nothing about which are valid.
   */
  @Post('auth/logout')
  @HttpCode(204)
  async logout(@Req() req: Request): Promise<void> {
    const header = req.header('authorization') ?? '';
    const jti = header.startsWith('Bearer ') ? this.tokens.tokenId(header.slice(7).trim()) : null;
    if (jti) await this.store.claimNonce(`${RENEWAL_CLAIM_PREFIX}${jti}`);
  }

  @Get('profile')
  @UseGuards(WalletAuthGuard)
  async getProfile(@Req() req: Request): Promise<Record<string, unknown>> {
    const wallet = authWallet(req);
    return profileResponse(await this.store.getAccount(wallet), wallet);
  }

  @Post('profile')
  @HttpCode(200)
  @UseGuards(WalletAuthGuard)
  async saveProfile(@Req() req: Request): Promise<Record<string, unknown>> {
    const wallet = authWallet(req);
    const body = validateBody(ProfileSchema, req.body);
    this.limiter.hit(req, 'profile', '20/hour');
    const name = stripHead(body.display_name || '', 80);
    const email = stripHead(body.email || '', 254);
    if (!name) throw new HttpError(400, 'display_name is required');
    if (email && (!email.includes('@') || email.startsWith('@') || email.endsWith('@'))) {
      throw new HttpError(400, 'email does not look like an address');
    }
    const account = await this.store.upsertAccount(wallet, name, email);
    return profileResponse(account, wallet);
  }

  @Post('fund')
  @HttpCode(200)
  async fund(@Req() req: Request): Promise<Record<string, unknown>> {
    const body = validateBody(PublicKeySchema, req.body);
    this.limiter.hit(req, 'fund', '5/minute');
    if (!this.settings.stellar.friendbotUrl) {
      throw new HttpError(
        400,
        'Auto-funding is unavailable on this network. ' +
          'Fund the account externally (exchange withdrawal or another funded account).',
      );
    }
    const funded = await this.accounts.fundTestnet(body.public_key);
    if (!funded) throw new HttpError(400, 'Friendbot funding failed');
    return { funded: true, public_key: body.public_key };
  }

  /**
   * Testnet only: report the USDC balance, hand back a trustline transaction
   * when the wallet has none, and mint test USDC when the balance is zero.
   */
  @Post('prepare-wallet')
  @HttpCode(200)
  @UseGuards(WalletAuthGuard)
  async prepareWallet(@Req() req: Request): Promise<Record<string, unknown>> {
    const wallet = authWallet(req);
    const body = validateBody(PublicKeySchema, req.body);
    this.limiter.hit(req, 'prepare-wallet', '3/hour');
    const publicKey = body.public_key;
    if (this.settings.stellar.network === 'public') {
      throw new HttpError(403, 'Mainnet does not provide test USDC mint. Acquire real USDC externally.');
    }
    if (publicKey !== wallet) {
      throw new HttpError(403, 'X-Wallet-Auth wallet does not match the public_key in the request body.');
    }
    const cooldown = this.settings.prepareWalletMintCooldownSeconds;
    const lastMint = await this.store.lastMintAt(publicKey);
    if (lastMint !== null) {
      const elapsed = nowSeconds() - lastMint;
      if (elapsed < cooldown) {
        throw new HttpError(429, `Mint cooldown active for this wallet. Retry in ${Math.trunc(cooldown - elapsed)}s.`);
      }
    }

    const usdc = this.settings.x402.usdcAddress;
    const passphrase = this.settings.stellar.passphrase;
    let balance: bigint;
    let hasTrustline: boolean;
    try {
      if (!usdc) throw new Error('X402_USDC_ADDRESS is not set');
      const result = await simulateRead(
        this.chain.rpc(),
        passphrase,
        new Account(Keypair.random().publicKey(), '0'),
        usdc,
        'balance',
        [ScVal.address(publicKey)],
      );
      const native: unknown = result ? scValToNative(result) : null;
      if (typeof native !== 'bigint' && typeof native !== 'number') throw new Error('balance is not an integer');
      balance = BigInt(native);
      hasTrustline = true;
    } catch {
      balance = 0n;
      hasTrustline = false;
    }

    let trustlineXdr: string | null = null;
    if (!hasTrustline) {
      const orchestrator = this.orchestrator.keypair();
      if (orchestrator) {
        const account = await this.chain.horizon().loadAccount(publicKey);
        const tx = new TransactionBuilder(account, { fee: '100', networkPassphrase: passphrase })
          .addOperation(Operation.changeTrust({ asset: new Asset('USDC', orchestrator.publicKey()) }))
          .setTimeout(300)
          .build();
        trustlineXdr = tx.toXDR();
      }
    }

    let mintTx: string | null = null;
    let mintError: string | null = null;
    if (hasTrustline && balance === 0n) {
      const orchestrator = this.orchestrator.keypair();
      if (!orchestrator) {
        mintError = 'ORCHESTRATOR_SECRET_KEY not configured';
        this.logger.error(
          'prepare_wallet mint failed: orchestrator key not loaded ' +
            `(env ORCHESTRATOR_SECRET_KEY missing or empty); wallet=${publicKey}`,
        );
      } else {
        try {
          const server = this.chain.rpc();
          const source = await server.getAccount(orchestrator.publicKey());
          const tx = new TransactionBuilder(source, { fee: '100', networkPassphrase: passphrase })
            .addOperation(
              Operation.invokeContractFunction({
                contract: usdc as string,
                function: 'mint',
                args: [ScVal.address(publicKey), ScVal.i128(MINT_STROOPS)],
              }),
            )
            .setTimeout(30)
            .build();
          const sim = await server.simulateTransaction(tx);
          const simError = simulationError(sim);
          if (simError) {
            mintError = `simulation error: ${simError}`;
            this.logger.error(`prepare_wallet mint simulation failed: wallet=${publicKey} error=${simError}`);
          } else {
            const prepared = rpc.assembleTransaction(tx, sim).build();
            prepared.sign(orchestrator);
            const resp = await server.sendTransaction(prepared);
            // As in the original: the hash is reported without waiting for the status.
            mintTx = resp.hash;
            balance = BigInt(MINT_STROOPS);
            await this.store.recordMint(publicKey);
          }
        } catch (error) {
          mintError = errorWithType(error);
          this.logger.error(`prepare_wallet mint failed: wallet=${publicKey}: ${mintError}`);
        }
      }
    }

    return {
      public_key: publicKey,
      has_trustline: hasTrustline,
      usdc_balance: jsonInt(balance),
      usdc_balance_display: balance ? (Number(balance) / 10_000_000).toFixed(2) : '0',
      trustline_xdr: trustlineXdr,
      mint_tx: mintTx,
      mint_error: mintError,
      usdc_contract: usdc,
    };
  }
}
