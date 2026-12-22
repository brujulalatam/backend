import { randomBytes } from 'node:crypto';
import { Controller, Get, HttpCode, Inject, Logger, Param, Post, Query, Req, Res, UseFilters, UseGuards } from '@nestjs/common';
import { StrKey } from '@stellar/stellar-sdk';
import type { Request, Response } from 'express';
import { errorMessage, errorWithType, nowSeconds } from '@/marketplace/common/py';
import { MARKETPLACE_SETTINGS, type MarketplaceSettings } from '@/marketplace/config/settings';
import { DeliveryService } from '@/marketplace/escrow-v2/delivery.service';
import { EscrowEventIndexer } from '@/marketplace/escrow-v2/event-indexer';
import { verifyEvidence } from '@/marketplace/evidence/evidence-format';
import { DetailExceptionFilter } from '@/marketplace/http/detail-exception.filter';
import { HttpError } from '@/marketplace/http/errors';
import { ApprovedWalletGuard, WalletAuthGuard } from '@/marketplace/http/guards';
import { RateLimiter } from '@/marketplace/http/rate-limiter';
import { authWallet } from '@/marketplace/http/request-context';
import { queryInt, validateBody } from '@/marketplace/http/validation';
import { McpClient } from '@/marketplace/mcp/mcp-client';
import { explorerBase, sseEvent, startSse } from '@/marketplace/routes/support';
import { ContractCallError, ContractsV2, toJson, type UnsignedCall } from '@/marketplace/stellar/v2/contracts-v2';
import { WASM_HASHES } from '@/marketplace/stellar/v2/specs.generated';
import { EscrowV2Store } from '@/marketplace/store/escrow-v2-store';

/**
 * The client-controlled escrow (contracts/usdc-escrow-v2) and the agent registry (contracts/tool-registry-v2).
 *
 * The API never signs for a client or an agent owner: it builds unsigned transactions for their wallets, relays
 * the signed ones, and reads what happened from the contracts and their events. The only keys it signs with are
 * the demo agents' delivery keys (`submit` only) and the keeper (fees for permissionless calls).
 */
const USDC_DECIMALS = 7;
const DEFAULT_DELIVERY_SECONDS = 3600;
const DEFAULT_REVIEW_SECONDS = 86_400;
const MAX_TASK_CHARS = 20_000;

/** Exact decimal USDC → base units (7 decimals). Throws on anything that is not a positive plain decimal. */
export function parseUsdc(text: string): bigint {
  const trimmed = String(text).trim();
  const match = /^(\d{1,12})(?:\.(\d{1,7}))?$/.exec(trimmed);
  if (!match) throw new HttpError(400, `Invalid USDC amount '${text}' (up to 7 decimals)`);
  const units = BigInt(match[1]!) * 10n ** BigInt(USDC_DECIMALS) + BigInt((match[2] ?? '').padEnd(USDC_DECIMALS, '0'));
  return units;
}

export function formatUsdc(units: bigint | string): string {
  const value = BigInt(units);
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const whole = abs / 10n ** BigInt(USDC_DECIMALS);
  const fraction = (abs % 10n ** BigInt(USDC_DECIMALS)).toString().padStart(USDC_DECIMALS, '0').replace(/0+$/, '');
  return `${negative ? '-' : ''}${whole}${fraction ? `.${fraction}` : ''}`;
}

function requireAccount(value: unknown, field: string): string {
  const text = String(value ?? '').trim();
  if (!StrKey.isValidEd25519PublicKey(text) && !StrKey.isValidContract(text)) {
    throw new HttpError(400, `${field} must be a Stellar address (G... or C...)`);
  }
  return text;
}

function newTaskId(): string {
  return `v2-${randomBytes(12).toString('hex')}`;
}

const CreateSchema = {
  task: { type: 'str' },
  shares: { type: 'list' },
  arbiter: { type: 'str' },
  deadline_seconds: { type: 'int', default: DEFAULT_DELIVERY_SECONDS },
  review_window_seconds: { type: 'int', default: DEFAULT_REVIEW_SECONDS },
} as const;

const ActionSchema = {
  action: { type: 'str' },
  source: { type: 'str' },
  client_amount_usdc: { type: 'str', nullable: true, default: null },
  reason: { type: 'str', nullable: true, default: null },
  recipient: { type: 'str', nullable: true, default: null },
} as const;

const AgentBuildSchema = {
  action: { type: 'str' },
  handle: { type: 'str' },
  owner: { type: 'str', nullable: true, default: null },
  profile: { type: 'dict', nullable: true, default: null },
  active: { type: 'bool', nullable: true, default: null },
} as const;

const RelaySchema = { signed_xdr: { type: 'str' } } as const;

const VerifySchema = {
  task_id: { type: 'str' },
  handle: { type: 'str' },
  document: { type: 'dict' },
  zip_base64: { type: 'str', nullable: true, default: null },
} as const;

/** The escrow functions a wallet can ask a transaction for, and who may sign each. */
const ESCROW_ACTIONS: Record<string, { signer: 'client' | 'arbiter' | 'anyone'; args: (body: ActionBody) => Record<string, unknown> }> = {
  approve: { signer: 'client', args: () => ({}) },
  settle_team: { signer: 'client', args: () => ({}) },
  reject: {
    signer: 'client',
    args: (body) => {
      const reason = String(body.reason ?? '').trim().toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(reason)) {
        throw new HttpError(400, 'reason must be the SHA-256 (hex) of the written reason for the rejection');
      }
      return { reason: Buffer.from(reason, 'hex') };
    },
  },
  settle_mutual: { signer: 'client', args: (body) => ({ client_amount: clientAmount(body) }) },
  arbitrate: { signer: 'arbiter', args: (body) => ({ client_amount: clientAmount(body) }) },
  refund_expired: { signer: 'anyone', args: () => ({}) },
  release_after_review: { signer: 'anyone', args: () => ({}) },
  split_after_arbitration_timeout: { signer: 'anyone', args: () => ({}) },
  claim: { signer: 'anyone', args: (body) => ({ recipient: requireAccount(body.recipient, 'recipient') }) },
  extend_ttl: { signer: 'anyone', args: () => ({}) },
};

interface ActionBody {
  client_amount_usdc: string | null;
  reason: string | null;
  recipient: string | null;
}

function clientAmount(body: ActionBody): bigint {
  if (body.client_amount_usdc === null) throw new HttpError(400, 'client_amount_usdc is required');
  if (String(body.client_amount_usdc).trim() === '0') return 0n;
  return parseUsdc(body.client_amount_usdc);
}

@Controller('api/v2')
@UseFilters(DetailExceptionFilter)
export class EscrowV2Controller {
  private readonly logger = new Logger('escrow-v2');

  constructor(
    private readonly contracts: ContractsV2,
    private readonly store: EscrowV2Store,
    private readonly delivery: DeliveryService,
    private readonly indexer: EscrowEventIndexer,
    private readonly mcp: McpClient,
    private readonly limiter: RateLimiter,
    @Inject(MARKETPLACE_SETTINGS) private readonly settings: MarketplaceSettings,
  ) {}

  private explorer(): string {
    return explorerBase(this.settings.stellar.network);
  }

  private requireConfigured(): void {
    if (!this.contracts.configured()) throw new HttpError(503, 'The v2 escrow contracts are not configured');
  }

  private unsigned(call: UnsignedCall, extra: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      ...extra,
      unsigned_xdr: call.xdr,
      contract_id: call.contract_id,
      function: call.function,
      source: call.source,
      network_passphrase: call.network_passphrase,
      other_signers: call.other_signers,
    };
  }

  private async build(kind: 'escrow' | 'registry', fn: string, args: Record<string, unknown>, source: string) {
    try {
      return await this.contracts.build(kind, fn, args, source);
    } catch (error) {
      if (error instanceof ContractCallError) {
        throw new HttpError(error.contractError ? 409 : 400, error.message);
      }
      throw new HttpError(502, `Could not build the transaction: ${errorMessage(error)}`);
    }
  }

  @Get('config')
  config(): Record<string, unknown> {
    const escrow = this.settings.escrowV2.escrowContractId;
    const registry = this.settings.escrowV2.registryContractId;
    return {
      network: this.settings.stellar.network,
      network_passphrase: this.settings.stellar.passphrase,
      rpc_url: this.settings.stellar.publicRpcUrl,
      escrow_contract: escrow,
      registry_contract: registry,
      token: this.settings.escrowV2.tokenContractId,
      token_asset: 'Circle USDC. On testnet: faucet.circle.com, or swap friendbot XLM on the testnet DEX',
      wasm_hashes: WASM_HASHES,
      explorer: {
        escrow: escrow ? `${this.explorer()}/contract/${escrow}` : null,
        registry: registry ? `${this.explorer()}/contract/${registry}` : null,
      },
    };
  }

  // --- registry ----------------------------------------------------------------------------------------------

  @Get('agents')
  async agents(@Query('start') startParam: unknown, @Query('limit') limitParam: unknown): Promise<Record<string, unknown>> {
    this.requireConfigured();
    const start = Math.max(0, queryInt(startParam, 'start', 0));
    const limit = Math.max(1, Math.min(queryInt(limitParam, 'limit', 50), 50));
    const [count, agents] = await Promise.all([
      this.contracts.read<number>('registry', 'count'),
      this.contracts.read<unknown[]>('registry', 'list', { start, limit }),
    ]);
    const withRep = await Promise.all(
      (agents ?? []).map(async (agent) => {
        const handle = String((agent as { handle: string }).handle);
        const reputation = await this.contracts.read('registry', 'reputation', { handle });
        return { ...(toJson(agent) as Record<string, unknown>), reputation: toJson(reputation) };
      }),
    );
    return { count: Number(count), start, agents: withRep, registry_contract: this.contracts.contractId('registry') };
  }

  @Get('agents/:handle')
  async agent(@Param('handle') handle: string): Promise<Record<string, unknown>> {
    this.requireConfigured();
    const agent = await this.contracts.readOrNull('registry', 'agent', { handle }, 'UnknownAgent');
    if (!agent) throw new HttpError(404, `Agent '${handle}' is not in the registry`);
    const reputation = await this.contracts.read('registry', 'reputation', { handle });
    const events = await this.store.eventsForHandle(handle, 50);
    return {
      agent: toJson(agent),
      reputation: toJson(reputation),
      events: events.map((event) => ({ ...event, tx_url: `${this.explorer()}/tx/${event.tx_hash}` })),
    };
  }

  /** An unsigned registry transaction for the agent owner's wallet: register, update or set_active. */
  @Post('agents/build')
  @HttpCode(200)
  async buildAgent(@Req() req: Request): Promise<Record<string, unknown>> {
    this.requireConfigured();
    const body = validateBody(AgentBuildSchema, req.body);
    this.limiter.hit(req, 'v2-agents-build', '20/minute');
    const handle = body.handle.trim();
    if (body.action === 'set_active') {
      if (body.active === null) throw new HttpError(400, 'active is required');
      const terms = await this.contracts.read<{ owner: string } | null>('registry', 'terms', { handle });
      if (!terms) throw new HttpError(404, `Agent '${handle}' is not in the registry`);
      return this.unsigned(await this.build('registry', 'set_active', { handle, active: body.active }, terms.owner));
    }
    if (body.action !== 'register' && body.action !== 'update') {
      throw new HttpError(400, "action must be 'register', 'update' or 'set_active'");
    }
    const p = body.profile ?? {};
    const profile = {
      payout: requireAccount(p.payout, 'profile.payout'),
      delivery_key: requireAccount(p.delivery_key, 'profile.delivery_key'),
      max_price: parseUsdc(String(p.max_price_usdc ?? '')),
      arbiters: (Array.isArray(p.arbiters) ? p.arbiters : []).map((a, i) => requireAccount(a, `profile.arbiters[${i}]`)),
      url: String(p.url ?? ''),
      capabilities: (Array.isArray(p.capabilities) ? p.capabilities : []).map(String),
      model_tier: String(p.model_tier ?? ''),
      max_tokens: Number(p.max_tokens ?? 0),
    };
    if (body.action === 'register') {
      const owner = requireAccount(body.owner, 'owner');
      return this.unsigned(await this.build('registry', 'register', { owner, handle, profile }, owner));
    }
    const terms = await this.contracts.read<{ owner: string } | null>('registry', 'terms', { handle });
    if (!terms) throw new HttpError(404, `Agent '${handle}' is not in the registry`);
    return this.unsigned(await this.build('registry', 'update', { handle, profile }, terms.owner));
  }

  // --- escrows -----------------------------------------------------------------------------------------------

  /**
   * An unsigned `create_escrow` for the authenticated wallet. The task id is issued here and the job text kept
   * (it never goes on chain); the escrow exists once the wallet's signed transaction is on the ledger.
   */
  @Post('escrows/build-create')
  @HttpCode(200)
  @UseGuards(WalletAuthGuard, ApprovedWalletGuard)
  async buildCreate(@Req() req: Request): Promise<Record<string, unknown>> {
    this.requireConfigured();
    const client = authWallet(req);
    const body = validateBody(CreateSchema, req.body);
    this.limiter.hit(req, 'v2-build-create', '20/minute');
    const task = body.task.trim();
    if (!task || task.length > MAX_TASK_CHARS) throw new HttpError(400, `task must be 1-${MAX_TASK_CHARS} characters`);
    if (!body.shares.length) throw new HttpError(400, 'shares must name at least one agent');
    const shares = body.shares.map((raw, i) => {
      const share = (raw ?? {}) as Record<string, unknown>;
      const handle = String(share.handle ?? '').trim();
      if (!handle) throw new HttpError(400, `shares[${i}].handle is required`);
      return { handle, amount: parseUsdc(String(share.amount_usdc ?? '')) };
    });
    const now = Math.trunc(nowSeconds());
    const deadline = BigInt(now + body.deadline_seconds);
    const taskId = newTaskId();
    const call = await this.build(
      'escrow',
      'create_escrow',
      {
        client,
        task_id: taskId,
        shares,
        deadline,
        review_window: BigInt(body.review_window_seconds),
        arbiter: requireAccount(body.arbiter, 'arbiter'),
      },
      client,
    );
    await this.store.saveJob({ task_id: taskId, client, task_text: task, handles: shares.map((s) => s.handle) });
    const total = shares.reduce((sum, share) => sum + share.amount, 0n);
    return this.unsigned(call, {
      task_id: taskId,
      amount_usdc: formatUsdc(total),
      deadline_unix: Number(deadline),
      review_window_seconds: body.review_window_seconds,
    });
  }

  /** An unsigned escrow call for `source` (the client, the arbiter, or any account for the permissionless ones). */
  @Post('escrows/:task_id/build')
  @HttpCode(200)
  async buildAction(@Param('task_id') taskId: string, @Req() req: Request): Promise<Record<string, unknown>> {
    this.requireConfigured();
    const body = validateBody(ActionSchema, req.body);
    this.limiter.hit(req, 'v2-build-action', '30/minute');
    const action = Object.hasOwn(ESCROW_ACTIONS, body.action) ? ESCROW_ACTIONS[body.action] : undefined;
    if (!action) throw new HttpError(400, `Unknown action '${body.action}'`);
    const source = requireAccount(body.source, 'source');
    const escrow = await this.contracts.readOrNull<{ client: string; arbiter: string }>('escrow', 'escrow', { task_id: taskId }, 'NotFound');
    if (!escrow) throw new HttpError(404, 'No escrow on chain for this task id');
    if (action.signer === 'client' && source !== escrow.client) throw new HttpError(403, `${body.action} is signed by the client`);
    if (action.signer === 'arbiter' && source !== escrow.arbiter) throw new HttpError(403, `${body.action} is signed by the arbiter`);
    const call = await this.build('escrow', body.action, { task_id: taskId, ...action.args(body) }, source);
    return this.unsigned(call, { task_id: taskId, action: body.action });
  }

  /**
   * Relay a signed call to the v2 escrow or registry. Anyone may relay: what a transaction can do is decided by
   * its signatures and the contracts, not by who sends it.
   */
  @Post('tx')
  @HttpCode(200)
  async relay(@Req() req: Request): Promise<Record<string, unknown>> {
    this.requireConfigured();
    const body = validateBody(RelaySchema, req.body);
    this.limiter.hit(req, 'v2-tx', '30/minute');
    let parsed;
    try {
      parsed = this.contracts.parseSignedCall(body.signed_xdr);
    } catch (error) {
      throw new HttpError(400, errorMessage(error));
    }
    let sent;
    try {
      sent = await this.contracts.send(parsed.tx, parsed.kind, parsed.fn);
    } catch (error) {
      throw new HttpError(502, `Could not send the transaction: ${errorMessage(error)}`);
    }
    // Pick up the events of this transaction now rather than at the next indexer cycle.
    if (sent.status === 'SUCCESS') void this.indexer.runCycle();
    return {
      ...sent,
      function: parsed.fn,
      contract: parsed.kind,
      tx_url: `${this.explorer()}/tx/${sent.hash}`,
    };
  }

  @Get('escrows')
  async list(
    @Query('client') client: unknown,
    @Query('status') status: unknown,
    @Query('limit') limitParam: unknown,
  ): Promise<Record<string, unknown>> {
    const limit = Math.max(1, Math.min(queryInt(limitParam, 'limit', 25), 100));
    const rows = await this.store.listStates({
      limit,
      client: typeof client === 'string' && client ? client : undefined,
      status: typeof status === 'string' && status ? status : undefined,
    });
    return {
      escrows: rows.map((row) => ({
        ...row,
        amount_usdc: formatUsdc(row.amount),
        funded_tx_url: `${this.explorer()}/tx/${row.funded_tx}`,
      })),
      count: rows.length,
      source: 'contract events (Soroban RPC getEvents)',
      escrow_contract: this.settings.escrowV2.escrowContractId,
    };
  }

  @Get('escrows/:task_id')
  async detail(@Param('task_id') taskId: string): Promise<Record<string, unknown>> {
    this.requireConfigured();
    const chain = await this.contracts.readOrNull('escrow', 'escrow', { task_id: taskId }, 'NotFound');
    const [state, events, job, deliveries] = await Promise.all([
      this.store.getState(taskId),
      this.store.eventsForTask(taskId),
      this.store.getJob(taskId),
      this.store.deliveriesForTask(taskId),
    ]);
    if (!chain && !state && !job) throw new HttpError(404, 'Unknown task id');
    return {
      task_id: taskId,
      escrow: chain ? toJson(chain) : null,
      projection: state,
      job: job ? { status: job.status, handles: job.handles, created_at: job.created_at } : null,
      deliveries: deliveries.map((d) => ({
        handle: d.handle,
        evidence_hash: d.evidence_hash,
        submit_tx: d.submit_tx,
        submit_tx_url: d.submit_tx ? `${this.explorer()}/tx/${d.submit_tx}` : null,
      })),
      events: events.map((event) => ({ ...event, tx_url: `${this.explorer()}/tx/${event.tx_hash}` })),
      contract_url: `${this.explorer()}/contract/${this.contracts.contractId('escrow')}`,
    };
  }

  /**
   * Run the hired agents for a funded escrow and deliver: each agent's ZIP and evidence are stored and the
   * evidence hash is submitted with its delivery key. Only the client that funded the escrow can start it.
   */
  @Post('escrows/:task_id/execute')
  @UseGuards(WalletAuthGuard, ApprovedWalletGuard)
  async execute(@Param('task_id') taskId: string, @Req() req: Request, @Res() res: Response): Promise<void> {
    this.requireConfigured();
    const wallet = authWallet(req);
    this.limiter.hit(req, 'v2-execute', '10/minute');
    const job = await this.store.getJob(taskId);
    if (!job) throw new HttpError(404, 'Unknown task id');
    const escrow = await this.contracts.readOrNull<{
      client: string;
      status: string;
      deadline: bigint;
      payees: { handle: string; evidence: unknown }[];
    }>('escrow', 'escrow', { task_id: taskId }, 'NotFound');
    if (!escrow) throw new HttpError(409, 'The escrow for this task is not on chain yet');
    if (escrow.client !== wallet) throw new HttpError(403, 'Only the client that funded the escrow can start it');
    if (toJson(escrow.status) !== 'Funded') throw new HttpError(409, `The escrow is ${String(toJson(escrow.status))}`);
    if (Number(escrow.deadline) <= nowSeconds()) throw new HttpError(409, 'The delivery deadline has passed');
    if (!(await this.store.moveJob(taskId, ['awaiting_funding', 'failed'], 'running'))) {
      throw new HttpError(409, 'This task is already running or delivered');
    }

    startSse(res);
    let delivered = 0;
    const pending = escrow.payees.filter((payee) => payee.evidence === null || payee.evidence === undefined);
    for (const payee of pending) {
      const handle = String(payee.handle);
      res.write(sseEvent('log', `Running ${handle}`));
      try {
        const a2a = await this.mcp.sendA2aMessage(job.task_text, { contextId: `${taskId}:${handle}`, skillId: handle });
        if (!a2a.output) {
          res.write(sseEvent('error', `${handle} returned no output (status: ${a2a.status})`));
          continue;
        }
        res.write(sseEvent('log', `${handle} finished; submitting its evidence`));
        const result = await this.delivery.deliver({
          taskId,
          handle,
          brief: job.task_text,
          output: a2a.output,
          calledTools: ['a2a'],
        });
        const data = {
          handle,
          evidence_hash: result.evidence_hash,
          verdict: result.verdict,
          submit_tx: result.submit.hash,
          submit_status: result.submit.status,
          tx_url: `${this.explorer()}/tx/${result.submit.hash}`,
        };
        if (result.submit.status === 'SUCCESS') {
          delivered++;
          res.write(sseEvent('delivered', `${handle} delivered`, data));
        } else {
          res.write(sseEvent('error', `${handle}: submit ${result.submit.status} ${result.submit.error ?? ''}`, data));
        }
      } catch (error) {
        this.logger.error(`execute ${taskId}/${handle}: ${errorWithType(error)}`);
        res.write(sseEvent('error', `${handle}: ${errorWithType(error)}`));
      }
    }
    const complete = delivered === pending.length;
    await this.store.moveJob(taskId, ['running'], complete ? 'delivered' : 'failed');
    void this.indexer.runCycle();
    res.end(
      sseEvent(complete ? 'complete' : 'error', complete ? 'Every agent delivered' : 'Some agents did not deliver', {
        delivered,
        expected: pending.length,
      }),
    );
  }

  /** The evidence document an agent submitted, checked against the hash in its `EvidenceSubmitted` event. */
  @Get('escrows/:task_id/evidence/:handle')
  async evidence(@Param('task_id') taskId: string, @Param('handle') handle: string): Promise<Record<string, unknown>> {
    this.requireConfigured();
    const delivery = await this.store.getDelivery(taskId, handle);
    if (!delivery) throw new HttpError(404, 'No delivery stored for this agent and task');
    const onChain = await this.onChainEvidence(taskId, handle);
    const document = JSON.parse(delivery.evidence_json) as Record<string, unknown>;
    return {
      document,
      on_chain_hash: onChain,
      verification: verifyEvidence(document, onChain, delivery.deliverable),
      submit_tx_url: delivery.submit_tx ? `${this.explorer()}/tx/${delivery.submit_tx}` : null,
    };
  }

  /** The delivered ZIP, for the client that paid for it. */
  @Get('escrows/:task_id/evidence/:handle/zip')
  @UseGuards(WalletAuthGuard)
  async zip(
    @Param('task_id') taskId: string,
    @Param('handle') handle: string,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    this.requireConfigured();
    const job = await this.store.getJob(taskId);
    if (!job || job.client !== authWallet(req)) throw new HttpError(404, 'Task not found or access denied');
    const delivery = await this.store.getDelivery(taskId, handle);
    if (!delivery) throw new HttpError(404, 'No delivery stored for this agent and task');
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${taskId}-${handle}.zip"`);
    res.end(delivery.deliverable);
  }

  /** Check an evidence document (and optionally its ZIP) against the chain. Needs nothing from Brújula's database. */
  @Post('evidence/verify')
  @HttpCode(200)
  async verify(@Req() req: Request): Promise<Record<string, unknown>> {
    this.requireConfigured();
    const body = validateBody(VerifySchema, req.body);
    this.limiter.hit(req, 'v2-evidence-verify', '30/minute');
    const zip = body.zip_base64 ? Buffer.from(body.zip_base64, 'base64') : null;
    const onChain = await this.onChainEvidence(body.task_id, body.handle);
    return { on_chain_hash: onChain, ...verifyEvidence(body.document, onChain, zip) };
  }

  /** The evidence hash the escrow holds for `handle` in `taskId`, read from the contract. */
  private async onChainEvidence(taskId: string, handle: string): Promise<string | null> {
    const escrow = await this.contracts.readOrNull<{ payees: { handle: string; evidence: unknown }[] }>(
      'escrow',
      'escrow',
      { task_id: taskId },
      'NotFound',
    );
    const payee = escrow?.payees.find((p) => String(p.handle) === handle);
    const evidence = payee ? toJson(payee.evidence) : null;
    return typeof evidence === 'string' && evidence ? evidence : null;
  }
}
