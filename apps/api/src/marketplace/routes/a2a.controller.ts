import { createHash } from 'node:crypto';
import { Controller, HttpCode, Logger, Post, Req, UseFilters, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { WalletAuthService } from '@/marketplace/auth/wallet-auth.service';
import { errorMessage, fixed7, uuidHex } from '@/marketplace/common/py';
import { DetailExceptionFilter } from '@/marketplace/http/detail-exception.filter';
import { HttpError } from '@/marketplace/http/errors';
import { X402Gate, X402Guard } from '@/marketplace/http/guards';
import { RateLimiter } from '@/marketplace/http/rate-limiter';
import { escrowTaskId, paymentWallet } from '@/marketplace/http/request-context';
import { validateBody } from '@/marketplace/http/validation';
import { type A2AResult, McpClient } from '@/marketplace/mcp/mcp-client';
import { formatOutput } from '@/marketplace/routes/support';
import { EscrowClient } from '@/marketplace/stellar/escrow';
import { Orchestrator } from '@/marketplace/stellar/orchestrator';

/**
 * The two x402-gated one-shot routes: an architecture debate through the
 * mcp-meta moderator, and a generic A2A execution. Each settles its escrow
 * at a flat rate on success and tries a refund on failure.
 */
const DebateSchema = { question: { type: 'str' } } as const;

const ExecuteA2ASchema = {
  task: { type: 'str' },
  context_id: { type: 'str', nullable: true, default: null },
} as const;

/** Flat settlement for a debate: 0.25 USDC. */
const DEBATE_STROOPS = 2_500_000;
/** Base settlement for an A2A execution: 0.10 USDC. */
const A2A_STROOPS = 1_000_000;

@Controller('api')
@UseFilters(DetailExceptionFilter)
export class A2AController {
  private readonly logger = new Logger('marketplace');

  constructor(
    private readonly mcp: McpClient,
    private readonly escrow: EscrowClient,
    private readonly orchestrator: Orchestrator,
    private readonly limiter: RateLimiter,
    private readonly auth: WalletAuthService,
  ) {}

  /**
   * Refund the escrow behind a failed call and answer 502: with the refund
   * in the detail when it was attempted, as a plain message otherwise (and
   * when the refund itself failed: the sweeper picks it up).
   */
  private async failWithRefund(taskId: string, message: string): Promise<never> {
    if (taskId) {
      try {
        const orchestrator = this.orchestrator.settlementKeypair();
        if (orchestrator) {
          const refundTx = await this.escrow.refundEscrow(orchestrator, taskId);
          throw new HttpError(502, { error: message, refund_tx: refundTx, escrow_task_id: taskId });
        }
      } catch (error) {
        if (error instanceof HttpError) throw error;
      }
    }
    throw new HttpError(502, message);
  }

  /**
   * The A2A conversation id, kept per wallet. mcp-meta keys a conversation by
   * its `contextId` alone, and the original passed the client's `context_id`
   * straight through, so anyone who knew (or guessed) another caller's id
   * could read and continue that conversation. Ids are now namespaced with a
   * hash of the authenticated wallet before they reach mcp-meta and returned
   * without it, so a client keeps using its own ids and never reaches
   * another wallet's. A `context_id` from a caller with no wallet is refused.
   */
  private async conversation(
    req: Request,
    clientContextId: string | null,
  ): Promise<{ upstream: string | null; toClient: (id: string | null) => string | null }> {
    let wallet = paymentWallet(req);
    if (!wallet && (req.header('authorization') || req.header('x-wallet-auth'))) {
      wallet = await this.auth.authenticate(req);
    }
    if (!wallet) {
      if (clientContextId) throw new HttpError(401, 'context_id requires wallet authentication');
      return { upstream: null, toClient: (id) => id };
    }
    const prefix = `${createHash('sha256').update(`a2a-context\n${wallet}`).digest('hex').slice(0, 24)}:`;
    return {
      upstream: prefix + (clientContextId || uuidHex()),
      toClient: (id) => (id !== null && id.startsWith(prefix) ? id.slice(prefix.length) : id),
    };
  }

  private async settleFlat(taskId: string, stroops: number, label: string): Promise<Record<string, unknown> | null> {
    if (!taskId) return null;
    try {
      const orchestrator = this.orchestrator.settlementKeypair();
      if (!orchestrator) return null;
      const settleTx = await this.escrow.settleEscrow(orchestrator, taskId, stroops);
      return { settle_tx: settleTx, actual_cost_usdc: fixed7(stroops / 10_000_000), escrow_task_id: taskId };
    } catch (error) {
      this.logger.error(`${label} settlement failed for ${taskId}: ${errorMessage(error)}`);
      return null;
    }
  }

  // FastAPI answered 200 for every POST; Nest defaults to 201.
  @Post('debate')
  @HttpCode(200)
  @UseGuards(X402Guard)
  // The escrow must outlive the 180 s debate plus the settlement.
  @X402Gate({ price: '0.25', estimate: 'debate', escrow: { minDeadlineSeconds: 210 } })
  async debate(@Req() req: Request): Promise<unknown> {
    const body = validateBody(DebateSchema, req.body);
    this.limiter.hit(req, 'debate', '3/minute');
    const taskId = escrowTaskId(req);
    let result: unknown;
    try {
      result = await this.mcp.executeTool('adr-moderator.debate', { question: body.question }, 180);
    } catch (error) {
      return this.failWithRefund(taskId, `Debate execution failed: ${errorMessage(error)}`);
    }
    const settlement = await this.settleFlat(taskId, DEBATE_STROOPS, 'Debate');
    if (result && typeof result === 'object' && !Array.isArray(result)) {
      const record = result as Record<string, unknown>;
      record.settlement = settlement;
      record.settlement_status = settlement ? 'settled' : 'pending';
    }
    return result;
  }

  @Post('execute-a2a')
  @HttpCode(200)
  @UseGuards(X402Guard)
  // The escrow must outlive the 120 s A2A call plus the settlement.
  @X402Gate({ price: '0.10', estimate: 'a2a', escrow: { minDeadlineSeconds: 150 } })
  async executeA2a(@Req() req: Request): Promise<Record<string, unknown>> {
    const body = validateBody(ExecuteA2ASchema, req.body);
    this.limiter.hit(req, 'execute-a2a', '5/minute');
    const taskId = escrowTaskId(req);
    const context = await this.conversation(req, body.context_id);
    let a2a: Partial<A2AResult> = {};
    try {
      a2a = await this.mcp.sendA2aMessage(body.task, { contextId: context.upstream, timeout: 120 });
    } catch (error) {
      await this.failWithRefund(taskId, `A2A execution failed: ${errorMessage(error)}`);
    }
    const rawOutput = a2a.output;
    if (!rawOutput) await this.failWithRefund(taskId, `A2A returned no output (status: ${a2a.status ?? 'None'})`);

    const settlement = await this.settleFlat(taskId, A2A_STROOPS, 'A2A');
    return {
      output: formatOutput(rawOutput as string),
      status: a2a.status ?? 'completed',
      task_id: a2a.task_id ?? '',
      context_id: context.toClient(a2a.context_id ?? null),
      escrow_task_id: taskId,
      settlement,
      settlement_status: settlement ? 'settled' : 'pending',
    };
  }
}
