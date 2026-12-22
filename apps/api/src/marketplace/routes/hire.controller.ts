import { Controller, Get, HttpCode, Inject, Logger, Param, Post, Query, Req, Res, UseFilters, UseGuards } from '@nestjs/common';
import { Keypair, TransactionBuilder } from '@stellar/stellar-sdk';
import type { Request, Response } from 'express';
import {
  errorMessage,
  errorWithType,
  fixed7,
  nowSeconds,
  pyFloatStr,
  pyHead,
  pySplit,
  pyStr,
  pyTruthy,
  RuntimeError,
  sleep,
  uuidHex,
} from '@/marketplace/common/py';
import { MARKETPLACE_SETTINGS, type MarketplaceSettings } from '@/marketplace/config/settings';
import { queryHebbian, KnowledgeService, reinforceHebbian, storeOutput } from '@/marketplace/hebbian/knowledge-store';
import { DetailExceptionFilter } from '@/marketplace/http/detail-exception.filter';
import { HttpError } from '@/marketplace/http/errors';
import { ApprovedWalletGuard, WalletAuthGuard, X402Gate, X402Guard } from '@/marketplace/http/guards';
import { RateLimiter } from '@/marketplace/http/rate-limiter';
import { authWallet, paymentWallet } from '@/marketplace/http/request-context';
import { queryInt, validateBody } from '@/marketplace/http/validation';
import { McpClient } from '@/marketplace/mcp/mcp-client';
import { agent8004Id, explorerBase, findTool, formatOutput, sseEvent, startSse, withRep } from '@/marketplace/routes/support';
import { StellarChain } from '@/marketplace/stellar/chain';
import { DEFAULT_TESTNET_REGISTRY, Identity8004 } from '@/marketplace/stellar/identity';
import { EscrowClient } from '@/marketplace/stellar/escrow';
import { type EscrowDeposit, isServerIssuedTaskId, NotAnEscrowDeposit, readEscrowDeposit } from '@/marketplace/stellar/escrow-deposit';
import { buildEvidencePackage, EvidenceClient, EvidenceNotConfigured, evidenceHash, verifyDelivery } from '@/marketplace/stellar/evidence';
import { Orchestrator } from '@/marketplace/stellar/orchestrator';
import { stroopsToXlm, ToolRegistry } from '@/marketplace/stellar/tool-registry';
import { TaskConflictError, type TaskRecord, TaskRecords } from '@/marketplace/store/task-records';
import { TaskStore } from '@/marketplace/store/task-store';
import { matchCapabilities } from '@/marketplace/team/team';
import { EscrowPayments } from '@/marketplace/x402/escrow-payments';

/**
 * Single-agent marketplace flow: discover, hire (x402), client-signed escrow
 * payments, execution over A2A (SSE), the evidence-gated result, and the
 * escrow views. Paths, bodies, status codes and messages are those of the
 * original `server.py`.
 */
const DiscoverSchema = {
  task: { type: 'str' },
  capabilities: { type: 'list[str]' },
  budget_xlm: { type: 'float' },
} as const;

const HireSchema = {
  agent_handle: { type: 'str' },
  task: { type: 'str' },
  budget_xlm: { type: 'float' },
  user_public_key: { type: 'str', nullable: true, default: null },
} as const;

const BuildPaymentSchema = {
  agent_handle: { type: 'str' },
  amount_usdc: { type: 'str' },
  user_public_key: { type: 'str' },
} as const;

const BuildGenericPaymentSchema = {
  amount_usdc: { type: 'str' },
  user_public_key: { type: 'str' },
  deadline_seconds: { type: 'int', default: 300 },
} as const;

const SubmitPaymentSchema = {
  signed_xdr: { type: 'str' },
  agent_handle: { type: 'str' },
  task: { type: 'str' },
  budget_xlm: { type: 'float' },
  task_id: { type: 'str', nullable: true, default: null },
  link_task_id: { type: 'str', nullable: true, default: null },
} as const;

const LinkEscrowSchema = {
  task_id: { type: 'str' },
  escrow_tx: { type: 'str' },
  wallet_address: { type: 'str', default: '' },
} as const;

/** Python `float(text)`: ValueError on anything that is not a number. */
export function pyFloatParse(text: string): number {
  const trimmed = text.trim().replace(/_/g, '');
  if (!/^[+-]?((\d+\.?\d*|\.\d+)([eE][+-]?\d+)?|inf|infinity|nan)$/i.test(trimmed)) {
    throw new Error(`could not convert string to float: '${text}'`);
  }
  const lower = trimmed.toLowerCase().replace(/^[+-]/, '');
  if (lower === 'inf' || lower === 'infinity') return trimmed.startsWith('-') ? -Infinity : Infinity;
  if (lower === 'nan') return Number.NaN;
  return Number(trimmed);
}

/** `int(float(amount_usdc) * 10_000_000)`. */
export function usdcToStroops(amountUsdc: string): number {
  const value = pyFloatParse(amountUsdc) * 10_000_000;
  if (!Number.isFinite(value)) throw new Error('cannot convert float to integer');
  return Math.trunc(value);
}

@Controller('api')
@UseFilters(DetailExceptionFilter)
export class HireController {
  private readonly logger = new Logger('marketplace');
  /** Seconds between confirmation polls in submit-payment (2 s, as in the original). */
  pollIntervalMs = 2000;

  constructor(
    private readonly registry: ToolRegistry,
    private readonly records: TaskRecords,
    private readonly store: TaskStore,
    private readonly escrow: EscrowClient,
    private readonly evidence: EvidenceClient,
    private readonly identity: Identity8004,
    private readonly orchestrator: Orchestrator,
    private readonly chain: StellarChain,
    private readonly mcp: McpClient,
    private readonly knowledge: KnowledgeService,
    private readonly limiter: RateLimiter,
    private readonly escrowPayments: EscrowPayments,
    @Inject(MARKETPLACE_SETTINGS) private readonly settings: MarketplaceSettings,
  ) {}

  /** `submit_claim_task` on a background thread: best effort, never awaited. */
  private claimInBackground(orchestrator: Keypair, taskId: string, handle: string, deadline: number): void {
    void this.registry.submitClaimTask(orchestrator, taskId, handle, deadline).catch((error: unknown) => {
      this.logger.warn(`claim_task failed for ${taskId}: ${errorMessage(error)}`);
    });
  }

  // FastAPI answered 200 for every POST; Nest defaults to 201.
  @Post('discover')
  @HttpCode(200)
  async discover(@Req() req: Request): Promise<Record<string, unknown>> {
    const body = validateBody(DiscoverSchema, req.body);
    this.limiter.hit(req, 'discover', '10/minute');
    const tools = await this.registry.listActiveFull();
    const matching = await withRep(
      this.registry,
      tools.filter((t) => matchCapabilities(t.capabilities, body.capabilities)),
    );
    const knowledge = await this.knowledge.load();
    const [recHandle, recConfidence] = queryHebbian(knowledge, body.capabilities);

    const agents: Record<string, unknown>[] = [];
    for (const tool of matching) {
      const costXlm = stroopsToXlm(tool.rate_stroops);
      if (costXlm > body.budget_xlm) continue;
      agents.push({
        handle: tool.handle,
        public_key: tool.agent,
        tier: tool.model_tier,
        capabilities: tool.capabilities,
        rate_stroops: tool.rate_stroops,
        rate_xlm: costXlm,
        rep_score: tool.rep_score ?? 0,
        hebbian_confidence: tool.handle === recHandle ? recConfidence : null,
      });
    }
    agents.sort((a, b) => {
      const ca = (a.hebbian_confidence as number | null) || 0;
      const cb = (b.hebbian_confidence as number | null) || 0;
      if (cb !== ca) return cb - ca;
      return (b.rep_score as number) - (a.rep_score as number);
    });
    return {
      agents,
      registry_contract: process.env.TOOL_REGISTRY_CONTRACT_ID ?? '',
      rep_contract: process.env.REP_ASSET_CONTRACT ?? '',
      hebbian_nodes: knowledge ? knowledge.graph.nodes.size : 0,
    };
  }

  @Post('hire')
  @HttpCode(200)
  @UseGuards(X402Guard)
  @X402Gate({ price: '0.10', estimate: 'hire' })
  async hire(@Req() req: Request): Promise<Record<string, unknown>> {
    const body = validateBody(HireSchema, req.body);
    this.limiter.hit(req, 'hire', '5/minute');
    const tool = findTool(await this.registry.listActiveFull(), body.agent_handle);
    if (!tool) throw new HttpError(404, `Agent '${body.agent_handle}' not found`);

    const payer = this.orchestrator.keypair();
    const taskId = uuidHex();
    const deadline = Math.trunc(nowSeconds()) + 300;
    let balanceId: string | null = null;
    let escrowTx: string | null = null;
    if (payer) {
      const created = await this.escrow.createEscrow(
        payer,
        tool.agent,
        pyFloatStr(stroopsToXlm(tool.rate_stroops)),
        deadline,
      );
      balanceId = created.balanceId;
      escrowTx = created.txHash;
      this.claimInBackground(payer, taskId, body.agent_handle, deadline);
    }
    await this.records.save(taskId, {
      task_id: taskId,
      wallet_address: paymentWallet(req),
      agent_handle: body.agent_handle,
      agent_capabilities: tool.capabilities,
      task: body.task,
      balance_id: balanceId,
      escrow_tx: balanceId ? escrowTx : null,
      deadline_unix: deadline,
      status: 'pending',
      result: null,
    });
    return { task_id: taskId, balance_id: balanceId, escrow_tx: balanceId ? escrowTx : null, deadline_unix: deadline };
  }

  @Post('build-payment')
  @HttpCode(200)
  async buildPayment(@Req() req: Request): Promise<Record<string, unknown>> {
    const body = validateBody(BuildPaymentSchema, req.body);
    this.limiter.hit(req, 'build-payment', '20/minute');
    const tool = findTool(await this.registry.listActiveFull(), body.agent_handle);
    if (!tool) throw new HttpError(404, `Agent '${body.agent_handle}' not found in registry`);

    const taskId = uuidHex();
    const deadlineUnix = Math.trunc(nowSeconds()) + 300;
    const amountStroops = usdcToStroops(body.amount_usdc);
    const orchestrator = this.orchestrator.keypair();
    let agentAddress = orchestrator ? orchestrator.publicKey() : tool.agent;

    // Where the agent gets paid, from the 8004 registry when it has an identity
    // there, so the client can check it against a registry nobody here controls.
    const id8004 = agent8004Id(body.agent_handle, (m) => this.logger.warn(m));
    const [paymentAddress, addressSource] = await this.identity.resolvePaymentAddress(id8004, agentAddress);
    if (!orchestrator) agentAddress = paymentAddress;

    try {
      const result = await this.escrow.buildEscrowTx({
        clientPublic: body.user_public_key,
        agentPublic: agentAddress,
        amountStroops,
        deadlineUnix,
        taskId,
      });
      return {
        unsigned_xdr: result.unsigned_xdr,
        task_id: taskId,
        deadline: deadlineUnix,
        agent_identity: {
          handle: body.agent_handle,
          agent_id_8004: id8004,
          payment_address: paymentAddress,
          address_source: addressSource,
          registry: process.env.IDENTITY_8004_CONTRACT || DEFAULT_TESTNET_REGISTRY,
        },
        amount_usdc: body.amount_usdc,
        destination: this.settings.x402.escrowContract,
        destination_label: `Escrow for ${body.agent_handle}`,
        token: 'USDC',
      };
    } catch (error) {
      if (error instanceof RuntimeError) throw new HttpError(500, `Escrow tx build failed: ${error.message}`);
      throw new HttpError(503, `Could not build payment transaction: ${errorMessage(error)}`);
    }
  }

  @Post('build-payment-generic')
  @HttpCode(200)
  async buildPaymentGeneric(@Req() req: Request): Promise<Record<string, unknown>> {
    const body = validateBody(BuildGenericPaymentSchema, req.body);
    this.limiter.hit(req, 'build-payment-generic', '20/minute');
    const taskId = `x402-${uuidHex().slice(0, 12)}`;
    const deadlineUnix = Math.trunc(nowSeconds()) + body.deadline_seconds;
    const amountStroops = usdcToStroops(body.amount_usdc);
    const orchestrator = this.orchestrator.keypair();
    const agentAddress = orchestrator ? orchestrator.publicKey() : body.user_public_key;
    try {
      const result = await this.escrow.buildEscrowTx({
        clientPublic: body.user_public_key,
        agentPublic: agentAddress,
        amountStroops,
        deadlineUnix,
        taskId,
      });
      return {
        unsigned_xdr: result.unsigned_xdr,
        task_id: taskId,
        deadline: deadlineUnix,
        amount_usdc: body.amount_usdc,
        destination: this.settings.x402.escrowContract,
        destination_label: 'USDC Escrow Contract',
        token: 'USDC',
      };
    } catch (error) {
      if (error instanceof RuntimeError) throw new HttpError(500, `Escrow tx build failed: ${error.message}`);
      throw new HttpError(503, `Could not build payment transaction: ${errorMessage(error)}`);
    }
  }

  @Post('submit-payment')
  @HttpCode(200)
  @UseGuards(WalletAuthGuard, ApprovedWalletGuard)
  async submitPayment(@Req() req: Request): Promise<Record<string, unknown>> {
    const wallet = authWallet(req);
    const body = validateBody(SubmitPaymentSchema, req.body);
    this.limiter.hit(req, 'submit-payment', '10/minute');

    let tool = null;
    if (!body.link_task_id) {
      tool = findTool(await this.registry.listActiveFull(), body.agent_handle);
      if (!tool) throw new HttpError(404, `Agent '${body.agent_handle}' not found`);
    }

    // What the signed transaction does is checked before it is sent: it must
    // be this wallet's own create_escrow deposit for the task, paying the
    // expected agent at least its rate. The original submitted whatever it
    // was given and then bound the record to the client's `task_id`.
    let deposit: EscrowDeposit;
    try {
      deposit = readEscrowDeposit(body.signed_xdr, this.settings.stellar.passphrase, this.settings.x402.escrowContract ?? '');
    } catch (error) {
      if (error instanceof NotAnEscrowDeposit) throw new HttpError(400, error.message);
      throw error;
    }
    if (deposit.source !== wallet) throw new HttpError(403, 'signed_xdr must be sent from the authenticated wallet');
    if (deposit.client !== wallet) {
      throw new HttpError(403, 'The escrow deposit must be funded by the authenticated wallet');
    }
    const orchestrator = this.orchestrator.keypair();
    let expectedAgent: string | null = orchestrator ? orchestrator.publicKey() : null;
    if (!expectedAgent && tool) {
      const id8004 = agent8004Id(body.agent_handle, (m) => this.logger.warn(m));
      [expectedAgent] = await this.identity.resolvePaymentAddress(id8004, tool.agent);
    }
    if (expectedAgent && deposit.agent !== expectedAgent) {
      throw new HttpError(400, 'The escrow deposit does not pay the expected agent');
    }
    const minStroops = tool ? BigInt(Math.max(1, Math.trunc(tool.rate_stroops || 0))) : 1n;
    if (deposit.amountStroops < minStroops) {
      throw new HttpError(400, `The escrow deposit is below the agent's rate (${minStroops} stroops)`);
    }

    let taskId: string;
    let linked: TaskRecord | null = null;
    if (body.link_task_id) {
      linked = await this.records.load(body.link_task_id, wallet);
      if (!linked) throw new HttpError(404, "Task not found or you don't own it");
      taskId = deposit.taskId;
    } else {
      if (body.task_id && body.task_id !== deposit.taskId) {
        throw new HttpError(400, 'task_id does not match the task id of the escrow deposit');
      }
      taskId = deposit.taskId;
      if (!isServerIssuedTaskId(taskId)) {
        throw new HttpError(400, 'The escrow deposit does not carry a task id issued by /api/build-payment');
      }
      if (await this.store.getTask(taskId)) throw new HttpError(409, 'Task id already in use');
    }

    let txHash: string;
    try {
      const server = this.chain.rpc();
      const envelope = TransactionBuilder.fromXDR(body.signed_xdr, this.settings.stellar.passphrase);
      const resp = await server.sendTransaction(envelope);
      if (resp.status === 'ERROR') {
        const detail = resp.errorResult ? resp.errorResult.toXDR('base64') : 'None';
        throw new RuntimeError(`Stellar rejected transaction: ${detail}`);
      }
      txHash = resp.hash;
      for (let i = 0; i < 30; i++) {
        const result = await server.getTransaction(txHash);
        const status = String(result.status).toUpperCase();
        if (status.includes('SUCCESS')) break;
        if (status.includes('FAILED')) throw new HttpError(502, `Transaction failed on Stellar: ${txHash}`);
        await sleep(this.pollIntervalMs);
      }
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(502, `Failed to submit transaction: ${errorMessage(error)}`);
    }

    // The escrow is read back from the chain; a task whose escrow is not
    // confirmed is kept (so the deposit is not lost) but cannot be executed
    // until it is.
    const escrowVerified = await this.escrowPayments.depositConfirmed(deposit.taskId, wallet, {
      minStroops,
      attempts: 3,
      intervalMs: this.pollIntervalMs,
    });

    const deadline = Math.trunc(nowSeconds()) + 300;
    if (orchestrator) {
      try {
        await this.registry.submitClaimTask(orchestrator, taskId, body.agent_handle, deadline);
      } catch {
        // best effort
      }
    }

    if (body.link_task_id && linked) {
      await this.store.updateTask(body.link_task_id, { escrow_tx: txHash });
      await this.records.update(body.link_task_id, { escrow_task_id: deposit.taskId, escrow_verified: escrowVerified });
      return {
        task_id: body.link_task_id,
        escrow_tx: txHash,
        deadline_unix: 'deadline_unix' in linked ? linked.deadline_unix : deadline,
      };
    }

    try {
      await this.records.save(taskId, {
        task_id: taskId,
        wallet_address: wallet,
        agent_handle: body.agent_handle,
        agent_capabilities: tool?.capabilities ?? [],
        task: body.task,
        balance_id: null,
        escrow_tx: txHash,
        deadline_unix: deadline,
        status: 'pending',
        result: null,
        escrow_task_id: deposit.taskId,
        escrow_verified: escrowVerified,
      });
    } catch (error) {
      if (error instanceof TaskConflictError) throw new HttpError(409, 'Task id already in use');
      throw error;
    }
    return { task_id: taskId, escrow_tx: txHash, deadline_unix: deadline };
  }

  @Get('execute/:task_id')
  @UseGuards(WalletAuthGuard, ApprovedWalletGuard)
  async execute(@Param('task_id') taskId: string, @Req() req: Request, @Res() res: Response): Promise<void> {
    const wallet = authWallet(req);
    const task = await this.records.load(taskId, wallet);
    if (!task) throw new HttpError(404, 'Task not found or access denied');
    await this.escrowPayments.requireVerified(task, taskId, wallet);
    const skillId = (task.agent_handle as string | null) || null;
    const isDebate = skillId === 'adr-debate';
    const text = String(task.task ?? '');

    startSse(res);
    res.write(sseEvent('log', 'Sending to A2A'));
    await this.records.update(taskId, { status: 'running' });
    try {
      if (isDebate) {
        let finalResult: unknown = null;
        try {
          for await (const evt of this.mcp.streamA2aMessage(text, { contextId: taskId, skillId })) {
            if (evt.event === 'progress') res.write(sseEvent('progress', '', evt.data));
            else if (evt.event === 'result') finalResult = evt.data;
            else if (evt.event === 'error') {
              await this.records.update(taskId, { status: 'failed' });
              res.end(sseEvent('error', pyStr(evt.data)));
              return;
            }
          }
        } catch (error) {
          await this.records.update(taskId, { status: 'failed' });
          res.end(sseEvent('error', pyStr({ error: errorMessage(error) })));
          return;
        }
        if (pyTruthy(finalResult)) {
          const result = finalResult as Record<string, unknown>;
          const parts: string[] = [];
          for (const artifact of (result.artifacts as Record<string, unknown>[] | undefined) ?? []) {
            for (const part of (artifact.parts as Record<string, unknown>[] | undefined) ?? []) {
              if (part.text) parts.push(String(part.text));
            }
          }
          const output = parts.length ? parts.join('\n\n') : null;
          if (output) {
            await this.records.update(taskId, {
              status: 'complete',
              context_id: 'contextId' in result ? result.contextId : taskId,
              result: { final_response: output, called_tools: ['a2a'] },
            });
            res.end(sseEvent('complete', 'Execution complete'));
          } else {
            await this.records.update(taskId, { status: 'failed' });
            res.end(sseEvent('error', 'A2A returned no output'));
          }
        } else {
          await this.records.update(taskId, { status: 'failed' });
          res.end(sseEvent('error', 'No result from streaming A2A'));
        }
        return;
      }

      const a2a = await this.mcp.sendA2aMessage(text, { contextId: taskId, skillId });
      res.write(sseEvent('tool_call', `A2A task: ${a2a.task_id}`));
      if (a2a.output) {
        await this.records.update(taskId, {
          status: 'complete',
          context_id: a2a.context_id,
          result: { final_response: a2a.output, called_tools: ['a2a'] },
        });
        res.end(sseEvent('complete', 'Execution complete', { output_preview: pyHead(a2a.output, 200) }));
      } else {
        await this.records.update(taskId, { status: 'failed' });
        res.end(sseEvent('error', `A2A returned no output (status: ${a2a.status})`));
      }
    } catch (error) {
      const detail = errorWithType(error);
      this.logger.error(`[EXECUTE ERROR] task=${taskId} error=${detail}`);
      await this.records.update(taskId, { status: 'failed' }).catch(() => undefined);
      res.end(sseEvent('error', detail));
    }
  }

  @Get('result/:task_id')
  @UseGuards(WalletAuthGuard)
  async result(@Param('task_id') taskId: string, @Req() req: Request): Promise<Record<string, unknown>> {
    const task = await this.records.load(taskId, authWallet(req));
    if (!task) throw new HttpError(404, 'Task not found or access denied');
    if (task.status !== 'complete' || !pyTruthy(task.result)) return { status: task.status, output: null };

    const result = task.result;
    if (!result || typeof result !== 'object' || Array.isArray(result)) {
      throw new TypeError('task result is not an object');
    }
    const record = result as Record<string, unknown>;
    if (!('final_response' in record)) throw new TypeError("KeyError: 'final_response'");
    const finalResponse = record.final_response;
    if (typeof finalResponse !== 'string') throw new TypeError('final_response is not a string');
    const calledTools = Array.isArray(record.called_tools) ? (record.called_tools as unknown[]) : [];
    const inputTokens = pySplit(String(task.task ?? '')).length;
    const outputTokens = pySplit(finalResponse).length;

    // The gate: build the evidence, decide the verdict, write it on-chain,
    // then ask the chain whether settling is justified.
    const pkg = buildEvidencePackage(taskId, String(task.agent_handle ?? ''), String(task.task ?? ''), finalResponse, calledTools);
    const evHash = evidenceHash(pkg);
    const [verdictPassed, verdictChecks] = verifyDelivery(pkg);
    const compliant = verdictPassed;
    const maxRatio = 200;
    const escrowOpen = () => pyTruthy(task.escrow_tx) && !pyTruthy(task.settled) && !pyTruthy(task.refunded);

    let attestation: Record<string, unknown> | null = null;
    if (escrowOpen()) {
      const orchestrator = this.orchestrator.settlementKeypair();
      if (orchestrator) {
        try {
          // The agent named in the attestation is the one the escrow entry will pay.
          const chainEntry = (await this.escrow.getEscrowStatus(taskId)) ?? {};
          const agentAddress = (chainEntry.agent as string | undefined) || orchestrator.publicKey();
          const att = await this.evidence.attest(orchestrator, taskId, agentAddress, evHash, verdictPassed);
          attestation = {
            tx: att.hash,
            status: att.status,
            passed: verdictPassed,
            evidence_hash: evHash.toString('hex'),
            checks: verdictChecks,
          };
        } catch (error) {
          if (error instanceof EvidenceNotConfigured) attestation = { status: 'NOT_CONFIGURED', error: error.message };
          else {
            this.logger.error(`Attestation failed for ${taskId}: ${errorMessage(error)}`);
            attestation = { status: 'ERROR', error: errorWithType(error) };
          }
        }
      }
    }

    // Hebbian reinforcement on success, once per task.
    if (compliant && !pyTruthy(task.hebbian_reinforced)) {
      const knowledge = await this.knowledge.load();
      const caps = Array.isArray(task.agent_capabilities) ? (task.agent_capabilities as string[]) : [];
      const handle = String(task.agent_handle ?? '');
      await reinforceHebbian(knowledge, caps.join(' '), handle);
      await storeOutput(knowledge, String(task.task ?? ''), handle, finalResponse, caps);
      await this.records.update(taskId, { hebbian_reinforced: true });
    }

    let settlement: Record<string, unknown> | null = null;
    let refund: Record<string, unknown> | null = null;
    let gateAllowed = false;
    let gateReason = 'not evaluated';
    if (escrowOpen()) {
      try {
        [gateAllowed, gateReason] = await this.evidence.settlementAllowed(taskId, pkg);
      } catch (error) {
        gateAllowed = false;
        gateReason = `gate unavailable (${errorWithType(error)})`;
      }
    }

    if (gateAllowed) {
      try {
        const contextId = 'context_id' in task ? task.context_id : taskId;
        const costResp = await this.mcp.get(`/v1/cost/${String(contextId)}`, 5);
        if (costResp.status === 200) {
          const costData = (await costResp.json()) as Record<string, unknown>;
          let actualStroops = Number(costData.total_stroops ?? 0);
          if (actualStroops === 0) {
            const tool = findTool(await this.registry.listActiveFull(), task.agent_handle);
            if (tool) actualStroops = tool.rate_stroops * Math.max(calledTools.length, 1);
          }
          const orchestrator = this.orchestrator.settlementKeypair();
          if (orchestrator && actualStroops > 0) {
            const settleTx = await this.escrow.settleEscrow(orchestrator, taskId, actualStroops);
            // As in the original: marked settled once the settle call returns, whatever its status.
            await this.records.update(taskId, { settled: 1 });
            task.settled = 1;
            settlement = {
              settle_tx: settleTx,
              actual_cost_stroops: actualStroops,
              actual_cost_usdc: fixed7(actualStroops / 10_000_000),
              cost_breakdown: costData.entries ?? [],
              by_agent: costData.by_agent ?? {},
            };
          }
        }
      } catch (error) {
        this.logger.error(`Settlement failed for ${taskId}: ${errorMessage(error)}`);
      }
    } else if (escrowOpen()) {
      // Refund only on a recorded failing verdict; an unreadable gate waits for a human.
      if (
        attestation &&
        (attestation.status === 'SUCCESS' || attestation.status === 'ALREADY_ATTESTED') &&
        attestation.passed === false
      ) {
        const orchestrator = this.orchestrator.settlementKeypair();
        if (orchestrator) {
          try {
            const r = await this.escrow.refundEscrow(orchestrator, taskId);
            if (r.status === 'SUCCESS') {
              await this.records.update(taskId, {
                refunded: 1,
                status: 'refunded',
                refund_tx_hash: r.hash || '',
                refund_reason: 'evidence_attestation_failed',
              });
              task.refunded = 1;
            }
            refund = {
              refund_tx: r.hash,
              status: r.status,
              reason: 'the evidence attestation recorded a failing verdict',
              failed_checks: verdictChecks.filter((c) => !c.passed),
            };
          } catch (error) {
            this.logger.error(`Refund failed for ${taskId}: ${errorMessage(error)}`);
            refund = { status: 'ERROR', error: errorWithType(error) };
          }
        }
      }
    }

    const now = nowSeconds();
    const deadline = 'deadline_unix' in task ? Number(task.deadline_unix ?? 0) : 0;
    let settlementStatus: string;
    if (pyTruthy(task.settled)) settlementStatus = 'settled';
    else if (pyTruthy(task.refunded)) settlementStatus = 'refunded';
    else if (gateAllowed && pyTruthy(task.escrow_tx) && now < deadline) settlementStatus = 'ready_for_claim';
    else if (pyTruthy(task.escrow_tx) && now >= deadline) settlementStatus = 'expired';
    else settlementStatus = 'pending';

    return {
      status: task.status,
      output: formatOutput(finalResponse),
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      compliant,
      max_ratio: maxRatio,
      balance_id: task.balance_id ?? null,
      escrow_tx: task.escrow_tx ?? null,
      evidence: {
        hash: evHash.toString('hex'),
        verdict: verdictPassed ? 'passed' : 'failed',
        checks: verdictChecks,
        attestation,
        gate: { allowed: gateAllowed, reason: gateReason },
        contract: process.env.EVIDENCE_CONTRACT || null,
      },
      refund,
      settlement,
      settlement_status: settlementStatus,
      deadline_unix: task.deadline_unix ?? null,
    };
  }

  @Get('result/:task_id/auth')
  @UseGuards(WalletAuthGuard)
  async resultAuth(@Param('task_id') taskId: string, @Req() req: Request): Promise<Record<string, unknown>> {
    const task = await this.records.load(taskId, authWallet(req));
    if (!task) throw new HttpError(404, 'Task not found or access denied');
    const resultData = task.result;
    if (task.status !== 'complete' || !pyTruthy(resultData)) return { status: task.status, output: null };
    const output =
      resultData && typeof resultData === 'object' && !Array.isArray(resultData)
        ? ((resultData as Record<string, unknown>).final_response ?? '')
        : pyStr(resultData);
    return {
      status: task.status,
      output: pyTruthy(output) ? formatOutput(output as string) : null,
      settlement_status: pyTruthy(task.settled) ? 'settled' : 'pending',
    };
  }

  /** Most recent tasks that locked money. Reads the database only, never the chain. */
  @Get('escrows')
  async escrows(@Query('limit') limitParam: unknown): Promise<Record<string, unknown>> {
    const limit = Math.max(1, Math.min(queryInt(limitParam, 'limit', 25), 100));
    const rows = await this.store.listWithEscrow(limit);
    const explorer = explorerBase(this.settings.stellar.network);
    const contract = this.settings.x402.escrowContract;
    return {
      escrows: rows.map((r) => ({
        task_id: r.task_id ?? null,
        agent_handle: r.agent_handle || '',
        escrow_tx: r.escrow_tx || '',
        status: r.status || '',
        settled: pyTruthy(r.settled),
        refunded: pyTruthy(r.refunded),
        deadline_unix: r.deadline_unix || 0,
        created_at: r.created_at || 0,
        refund_tx_hash: r.refund_tx_hash || '',
        tx_url: r.escrow_tx ? `${explorer}/tx/${String(r.escrow_tx)}` : '',
      })),
      count: rows.length,
      escrow_contract: contract || '',
      contract_url: contract ? `${explorer}/contract/${contract}` : '',
      network: this.settings.stellar.network,
    };
  }

  @Get('escrow/:task_id')
  async escrowStatus(@Param('task_id') taskId: string): Promise<Record<string, unknown>> {
    const result: Record<string, unknown> = { ...(await this.escrow.getEscrowStatus(taskId)) };
    const task = await this.records.load(taskId);
    if (task) {
      result.server_status = task.status ?? null;
      result.settled = pyTruthy(task.settled ?? false);
      result.refunded = pyTruthy(task.refunded ?? false);
      result.deadline_unix = task.deadline_unix ?? null;
    }
    return result;
  }

  @Post('link-escrow')
  @HttpCode(200)
  @UseGuards(WalletAuthGuard)
  async linkEscrow(@Req() req: Request): Promise<Record<string, unknown>> {
    const wallet = authWallet(req);
    const body = validateBody(LinkEscrowSchema, req.body);
    const task = await this.records.load(body.task_id, wallet);
    if (!task) throw new HttpError(404, 'Task not found or access denied');
    await this.store.updateTask(body.task_id, { escrow_tx: body.escrow_tx });
    if (!task.wallet_address) {
      try {
        await this.store.setWalletAddress(body.task_id, body.wallet_address || wallet);
      } catch {
        // best effort, as in the original
      }
    }
    return { linked: true, task_id: body.task_id, escrow_tx: body.escrow_tx };
  }
}
