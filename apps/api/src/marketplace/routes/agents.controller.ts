import { Controller, Get, HttpCode, Inject, Param, Post, Query, Req, Res, UseFilters, UseGuards } from '@nestjs/common';
import { FeeBumpTransaction, Keypair, TransactionBuilder } from '@stellar/stellar-sdk';
import type { Request, Response } from 'express';
import { errorMessage, RuntimeError, sleep } from '@/marketplace/common/py';
import { MARKETPLACE_SETTINGS, type MarketplaceSettings } from '@/marketplace/config/settings';
import { DetailExceptionFilter } from '@/marketplace/http/detail-exception.filter';
import { HttpError } from '@/marketplace/http/errors';
import { WalletAuthGuard } from '@/marketplace/http/guards';
import { authWallet } from '@/marketplace/http/request-context';
import { queryBool, validateBody } from '@/marketplace/http/validation';
import { findTool, onboardEvent, startSse } from '@/marketplace/routes/support';
import { fetchWithTimeout, StellarChain } from '@/marketplace/stellar/chain';
import { StellarAccounts } from '@/marketplace/stellar/identity';
import { stroopsToXlm, ToolRegistry } from '@/marketplace/stellar/tool-registry';

/**
 * The agent catalogue and agent lifecycle: registry listing, an agent's
 * on-chain detail, onboarding (SSE) and owner-signed deactivation.
 */
const OnboardSchema = {
  handle: { type: 'str' },
  url: { type: 'str', default: 'http://localhost:3001/invoke' },
  capabilities: { type: 'list[str]' },
  tier: { type: 'str' },
  rate_stroops: { type: 'int' },
  max_tokens: { type: 'int', default: 4096 },
} as const;

const BuildDeactivateSchema = { handle: { type: 'str' } } as const;

const SubmitDeactivateSchema = {
  signed_xdr: { type: 'str' },
  handle: { type: 'str' },
} as const;

/** Handles left behind by test runs and demos; hidden unless `?include_test=1`. */
const TEST_HANDLE = /^(test-|demo-)/;

/**
 * Text of a failed Horizon read, shaped like stellar_sdk's `BaseHorizonError`
 * string so `Account not found: ...` reads the same.
 */
async function horizonErrorText(resp: Response | globalThis.Response): Promise<string> {
  let problem: Record<string, unknown>;
  try {
    problem = (await (resp as globalThis.Response).json()) as Record<string, unknown>;
  } catch {
    problem = {};
  }
  const extras = problem.extras ?? null;
  return (
    `\n        type: ${String(problem.type ?? null)}\n        title: ${String(problem.title ?? null)}` +
    `\n        status: ${String(problem.status ?? (resp as globalThis.Response).status)}` +
    `\n        detail: ${String(problem.detail ?? null)}\n        extras: ${JSON.stringify(extras)}\n        `
  );
}

@Controller('api')
@UseFilters(DetailExceptionFilter)
export class AgentsController {
  /** Milliseconds between confirmation polls in submit-deactivate (2 s, as in the original). */
  pollIntervalMs = 2000;

  constructor(
    private readonly registry: ToolRegistry,
    private readonly chain: StellarChain,
    private readonly accounts: StellarAccounts,
    @Inject(MARKETPLACE_SETTINGS) private readonly settings: MarketplaceSettings,
  ) {}

  @Get('registry')
  async listRegistry(@Query('include_test') includeTestParam: unknown): Promise<Record<string, unknown>> {
    const includeTest = queryBool(includeTestParam, 'include_test', false);
    const agents: Record<string, unknown>[] = [];
    for (const tool of await this.registry.listActiveFull()) {
      if (!includeTest && TEST_HANDLE.test(tool.handle || '')) continue;
      let rep: number;
      try {
        rep = await this.registry.getRep(tool.agent);
      } catch {
        rep = 0;
      }
      agents.push({
        handle: tool.handle,
        public_key: tool.agent,
        tier: tool.model_tier,
        capabilities: tool.capabilities,
        rate_stroops: tool.rate_stroops,
        rate_xlm: stroopsToXlm(tool.rate_stroops),
        rep_score: rep,
      });
    }
    return { agents };
  }

  /** Horizon's view of an agent account: balances, claimable balances and the capability manifest. */
  @Get('agent/:public_key')
  async agentDetail(@Param('public_key') publicKey: string): Promise<Record<string, unknown>> {
    const horizon = this.settings.stellar.horizonUrl;
    let account: Record<string, unknown>;
    try {
      const resp = await fetchWithTimeout(
        this.chain.fetch,
        `${horizon}/accounts/${encodeURIComponent(publicKey)}`,
        { headers: { Accept: 'application/json' } },
        30,
      );
      if (!resp.ok) throw new RuntimeError(await horizonErrorText(resp));
      account = (await resp.json()) as Record<string, unknown>;
    } catch (error) {
      throw new HttpError(404, `Account not found: ${errorMessage(error)}`);
    }

    let claimable: unknown;
    try {
      const resp = await fetchWithTimeout(
        this.chain.fetch,
        `${horizon}/claimable_balances?claimant=${encodeURIComponent(publicKey)}`,
        { headers: { Accept: 'application/json' } },
        30,
      );
      if (!resp.ok) throw new Error(`Horizon returned ${resp.status}`);
      const page = (await resp.json()) as { _embedded: { records: unknown } };
      claimable = page._embedded.records;
    } catch {
      claimable = [];
    }

    const manifest = await this.accounts.readCapabilityManifest(publicKey);
    return {
      public_key: publicKey,
      manifest,
      balances: account.balances ?? [],
      claimable_balances: claimable,
      horizon_data: account.data ?? {},
    };
  }

  /** Create, fund and register a new agent account, streaming each step. The secret never leaves the server. */
  // FastAPI answered 200 for every POST; Nest defaults to 201.
  @Post('onboard')
  @HttpCode(200)
  async onboard(@Req() req: Request, @Res() res: Response): Promise<void> {
    const body = validateBody(OnboardSchema, req.body);
    startSse(res);
    const kp = Keypair.random();
    res.write(onboardEvent('keypair', 'done', { public_key: kp.publicKey() }));

    res.write(onboardEvent('fund', 'running'));
    if (!this.settings.stellar.friendbotUrl) {
      res.end(
        onboardEvent('fund', 'error', {
          message:
            'Auto-funding is unavailable on this network. ' + 'Fund the account externally and retry onboarding.',
        }),
      );
      return;
    }
    let funded: boolean;
    try {
      funded = await this.accounts.fundTestnet(kp.publicKey());
    } catch (error) {
      // fund_testnet raising ended the original stream without an event.
      res.end();
      throw error;
    }
    if (!funded) {
      res.end(onboardEvent('fund', 'error', { message: 'Friendbot failed' }));
      return;
    }
    await sleep(2000);
    res.write(onboardEvent('fund', 'done'));

    res.write(onboardEvent('manifest', 'running'));
    try {
      const txHash = await this.accounts.setCapabilityManifest(kp, body.capabilities, body.tier, body.rate_stroops);
      res.write(onboardEvent('manifest', 'done', { tx_hash: txHash }));
    } catch (error) {
      res.end(onboardEvent('manifest', 'error', { message: errorMessage(error) }));
      return;
    }

    res.write(onboardEvent('trustline', 'running'));
    try {
      const txHash = await this.accounts.establishRepTrustline(kp);
      res.write(onboardEvent('trustline', 'done', { tx_hash: txHash }));
    } catch (error) {
      res.end(onboardEvent('trustline', 'error', { message: errorMessage(error) }));
      return;
    }

    res.write(onboardEvent('register', 'running'));
    try {
      const agentUrl = body.url.endsWith(body.handle) ? body.url : `${body.url}/${body.handle}`;
      const txHash = await this.registry.submitRegisterTool(kp, {
        handle: body.handle,
        url: agentUrl,
        capabilities: body.capabilities,
        modelTier: body.tier,
        rateStroops: body.rate_stroops,
        maxTokens: body.max_tokens,
      });
      res.write(onboardEvent('register', 'done', { tx_hash: txHash }));
    } catch (error) {
      res.end(onboardEvent('register', 'error', { message: errorMessage(error) }));
      return;
    }

    res.end(onboardEvent('complete', 'done', { public_key: kp.publicKey() }));
  }

  /** Unsigned `deactivate_tool` for the owning agent to sign. */
  @Post('build-deactivate')
  @HttpCode(200)
  @UseGuards(WalletAuthGuard)
  async buildDeactivate(@Req() req: Request): Promise<Record<string, unknown>> {
    const wallet = authWallet(req);
    const body = validateBody(BuildDeactivateSchema, req.body);
    const tool = findTool(await this.registry.listActiveFull(), body.handle);
    if (!tool) throw new HttpError(404, `Agent '${body.handle}' not found in registry`);
    if (tool.agent !== wallet) throw new HttpError(403, 'Only the agent owner can deactivate');
    try {
      return await this.registry.buildDeactivateTx(wallet, body.handle);
    } catch (error) {
      if (error instanceof RuntimeError) throw new HttpError(500, `Deactivate tx build failed: ${error.message}`);
      throw new HttpError(503, `Could not build deactivate transaction: ${errorMessage(error)}`);
    }
  }

  /** Submit the owner-signed deactivation; the registry entry and the XDR source must both be the caller's. */
  @Post('submit-deactivate')
  @HttpCode(200)
  @UseGuards(WalletAuthGuard)
  async submitDeactivate(@Req() req: Request): Promise<Record<string, unknown>> {
    const wallet = authWallet(req);
    const body = validateBody(SubmitDeactivateSchema, req.body);
    const tool = findTool(await this.registry.listActiveFull(), body.handle);
    if (!tool) throw new HttpError(404, `Agent '${body.handle}' not found in registry`);
    if (tool.agent !== wallet) throw new HttpError(403, 'Only the agent owner can submit deactivate');

    try {
      const server = this.chain.rpc();
      let envelope: ReturnType<typeof TransactionBuilder.fromXDR>;
      try {
        envelope = TransactionBuilder.fromXDR(body.signed_xdr, this.settings.stellar.passphrase);
      } catch {
        throw new HttpError(400, 'Malformed signed_xdr');
      }
      const source = envelope instanceof FeeBumpTransaction ? envelope.innerTransaction.source : envelope.source;
      if (source !== wallet) {
        throw new HttpError(403, 'signed_xdr source account does not match authenticated wallet');
      }
      const resp = await server.sendTransaction(envelope);
      if (resp.status === 'ERROR') {
        const detail = resp.errorResult ? resp.errorResult.toXDR('base64') : 'None';
        throw new HttpError(502, `Stellar rejected transaction: ${detail}`);
      }
      const txHash = resp.hash;
      for (let i = 0; i < 15; i++) {
        const result = await server.getTransaction(txHash);
        const status = String(result.status).toUpperCase();
        if (status.includes('SUCCESS')) {
          this.registry.invalidateCache();
          return { tx_hash: txHash, handle: body.handle };
        }
        if (status.includes('FAILED')) throw new HttpError(502, `Transaction failed on Stellar: ${txHash}`);
        await sleep(this.pollIntervalMs);
      }
      return { tx_hash: txHash, handle: body.handle, status: 'pending' };
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(502, `Failed to submit deactivate transaction: ${errorMessage(error)}`);
    }
  }
}
