import { Controller, Get, Inject, Injectable, Res, UseFilters } from '@nestjs/common';
import type { Response } from 'express';
import { errorWithType, pyFloatStr, pyHead, pyStr, pyTruthy } from '@/marketplace/common/py';
import { MARKETPLACE_SETTINGS, type MarketplaceSettings } from '@/marketplace/config/settings';
import { DetailExceptionFilter } from '@/marketplace/http/detail-exception.filter';
import { HttpError } from '@/marketplace/http/errors';
import { McpClient } from '@/marketplace/mcp/mcp-client';
import { sseEvent, startSse } from '@/marketplace/routes/support';
import { fetchWithTimeout, StellarChain } from '@/marketplace/stellar/chain';
import { Orchestrator } from '@/marketplace/stellar/orchestrator';

/**
 * Liveness, the Stellar health snapshot and Prometheus gauges
 * (`api/stellar_health.py`), and the two testnet-only debug routes.
 */
const CACHE_TTL_MS = 15_000;

export interface StellarSnapshot {
  network: string;
  horizon_url: string;
  orchestrator: {
    configured: boolean;
    public_key: string | null;
    xlm_balance: number | null;
    min_balance_xlm: number;
    low_balance: boolean;
  };
  checks: { horizon_reachable: boolean };
}

@Injectable()
export class StellarHealth {
  private cache: { data: StellarSnapshot | null; expires: number } = { data: null, expires: 0 };

  constructor(
    private readonly chain: StellarChain,
    private readonly orchestrator: Orchestrator,
    @Inject(MARKETPLACE_SETTINGS) private readonly settings: MarketplaceSettings,
  ) {}

  /** Native balance, or null when Horizon cannot be read. */
  private async xlmBalance(publicKey: string): Promise<number | null> {
    try {
      const resp = await fetchWithTimeout(this.chain.fetch, `${this.settings.stellar.horizonUrl}/accounts/${publicKey}`, {}, 30);
      if (resp.status !== 200) return null;
      const account = (await resp.json()) as { balances?: { asset_type?: string; balance?: string }[] };
      for (const bal of account.balances ?? []) {
        if (bal.asset_type === 'native') {
          const value = Number(bal.balance ?? 0);
          return Number.isNaN(value) ? null : value;
        }
      }
      return 0;
    } catch {
      return null;
    }
  }

  /** Asked of Horizon directly, independent of whether a key is configured. */
  private async horizonReachable(): Promise<boolean> {
    try {
      const resp = await fetchWithTimeout(this.chain.fetch, this.settings.stellar.horizonUrl, {}, 5);
      return resp.status < 500;
    } catch {
      return false;
    }
  }

  async snapshot(): Promise<StellarSnapshot> {
    const now = performance.now();
    if (this.cache.data && now < this.cache.expires) return this.cache.data;
    const publicKey = this.orchestrator.publicKeyOrNull();
    const threshold = this.settings.stellarLowBalanceXlm;
    const horizonUp = await this.horizonReachable();
    let balance: number | null = null;
    let low = false;
    if (publicKey) {
      balance = await this.xlmBalance(publicKey);
      low = balance !== null && balance < threshold;
    }
    const data: StellarSnapshot = {
      network: this.settings.stellar.network,
      horizon_url: this.settings.stellar.horizonUrl,
      orchestrator: {
        configured: publicKey !== null,
        public_key: publicKey,
        xlm_balance: balance,
        min_balance_xlm: threshold,
        low_balance: low,
      },
      checks: { horizon_reachable: horizonUp },
    };
    this.cache = { data, expires: now + CACHE_TTL_MS };
    return data;
  }

  /** Drop the cached snapshot (tests). */
  reset(): void {
    this.cache = { data: null, expires: 0 };
  }
}

@Controller()
@UseFilters(DetailExceptionFilter)
export class SystemController {
  constructor(
    private readonly health: StellarHealth,
    private readonly mcp: McpClient,
    @Inject(MARKETPLACE_SETTINGS) private readonly settings: MarketplaceSettings,
  ) {}

  @Get('health')
  liveness(): { status: string } {
    return { status: 'ok' };
  }

  @Get('health/stellar')
  stellar(): Promise<StellarSnapshot> {
    return this.health.snapshot();
  }

  @Get('metrics/stellar')
  async metrics(@Res() res: Response): Promise<void> {
    const snap = await this.health.snapshot();
    const network = snap.network;
    const balance = snap.orchestrator.xlm_balance;
    const lines = [
      '# HELP stellar_orchestrator_xlm_balance Orchestrator account XLM balance.',
      '# TYPE stellar_orchestrator_xlm_balance gauge',
    ];
    if (balance !== null) lines.push(`stellar_orchestrator_xlm_balance{network="${network}"} ${pyFloatStr(balance)}`);
    lines.push(
      '# HELP stellar_horizon_up Horizon reachability (1=up, 0=down).',
      '# TYPE stellar_horizon_up gauge',
      `stellar_horizon_up{network="${network}"} ${snap.checks.horizon_reachable ? 1 : 0}`,
      '# HELP stellar_orchestrator_low_balance 1 when orchestrator XLM is below the threshold.',
      '# TYPE stellar_orchestrator_low_balance gauge',
      `stellar_orchestrator_low_balance{network="${network}"} ${snap.orchestrator.low_balance ? 1 : 0}`,
    );
    res.status(200);
    res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
    res.end(`${lines.join('\n')}\n`);
  }

  private requireDevEnvironment(): void {
    if (!this.settings.debugEndpoints || this.settings.stellar.network === 'public') throw new HttpError(404, 'Not found');
  }

  /** Connectivity and an A2A ping against mcp-meta. Testnet with `DEBUG_ENDPOINTS=true` only. */
  @Get('debug/mcp-meta')
  async debugMcpMeta(): Promise<Record<string, unknown>> {
    this.requireDevEnvironment();
    const headers = this.mcp.headers();
    const result: Record<string, unknown> = { mcp_url: this.mcp.url(), headers_keys: Object.keys(headers) };
    try {
      const resp = await this.mcp.get('/health', 10);
      result.health_status = resp.status;
      result.health_body = pyHead(await resp.text(), 200);
    } catch (error) {
      result.health_error = errorWithType(error);
    }
    try {
      const resp = await this.mcp.post(
        '/a2a',
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'message/send',
          params: { message: { role: 'user', parts: [{ kind: 'text', text: 'ping test' }] } },
        },
        30,
      );
      result.a2a_status = resp.status;
      result.a2a_body = pyHead(await resp.text(), 500);
    } catch (error) {
      result.a2a_error = errorWithType(error);
    }
    return result;
  }

  /** The streaming debate path end to end. Testnet with `DEBUG_ENDPOINTS=true` only: each call spends real model budget. */
  @Get('debug/stream-debate')
  async debugStreamDebate(@Res() res: Response): Promise<void> {
    this.requireDevEnvironment();
    startSse(res);
    res.write(sseEvent('log', 'Starting debug stream debate'));
    let finalResult: unknown = null;
    try {
      for await (const evt of this.mcp.streamA2aMessage('Redis vs Memcached?', {
        contextId: 'debug-test',
        skillId: 'adr-debate',
      })) {
        if (evt.event === 'progress') res.write(sseEvent('progress', '', evt.data));
        else if (evt.event === 'result') finalResult = evt.data;
        else if (evt.event === 'error') {
          res.end(sseEvent('error', pyStr(evt.data)));
          return;
        }
      }
    } catch (error) {
      res.end(sseEvent('error', pyStr({ error: error instanceof Error ? error.message : String(error) })));
      return;
    }
    res.end(pyTruthy(finalResult) ? sseEvent('complete', 'Debate finished') : sseEvent('error', 'No result'));
  }
}
