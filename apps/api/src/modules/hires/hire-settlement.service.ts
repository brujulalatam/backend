import { Injectable, Logger } from '@nestjs/common';
import { ApiError } from '@brujula/http';
import { errorMessage, pyTruthy } from '@/marketplace/common/py';
import { KnowledgeService, reinforceHebbian, storeOutput } from '@/marketplace/hebbian/knowledge-store';
import { McpClient } from '@/marketplace/mcp/mcp-client';
import { EscrowClient } from '@/marketplace/stellar/escrow';
import {
  buildEvidencePackage,
  EvidenceClient,
  EvidenceNotConfigured,
  type EvidencePackage,
  evidenceHash,
  verifyDelivery,
} from '@/marketplace/stellar/evidence';
import { Orchestrator } from '@/marketplace/stellar/orchestrator';
import { ToolRegistry } from '@/marketplace/stellar/tool-registry';
import { type TaskRecord, TaskRecords } from '@/marketplace/store/task-records';
import { type Refund, type Settlement, Settlements } from '@/marketplace/x402/settlements';
import { finalResponse, hireOf } from '@/modules/hires/hire-view';
import type { Attesting, HireSettlement } from '@/modules/hires/hires.interfaces';
import { HiresService } from '@/modules/hires/hires.service';

/** Checks what was delivered, writes the verdict on Stellar, and lets the chain decide who gets the money. */
@Injectable()
export class HireSettlements {
  private readonly logger = new Logger('HireSettlements');

  constructor(
    private readonly hires: HiresService,
    private readonly records: TaskRecords,
    private readonly escrow: EscrowClient,
    private readonly evidence: EvidenceClient,
    private readonly settlements: Settlements,
    private readonly orchestrator: Orchestrator,
    private readonly registry: ToolRegistry,
    private readonly mcp: McpClient,
    private readonly knowledge: KnowledgeService,
  ) {}

  async settle(wallet: string, taskId: string): Promise<HireSettlement> {
    const task = await this.hires.own(wallet, taskId);
    const output = finalResponse(task);
    if (task.status !== 'complete' || !output) throw new ApiError('wrong_state', { data: { hire_status: task.status } });

    const pkg = buildEvidencePackage(taskId, String(task.agent_handle ?? ''), String(task.task ?? ''), output, calledTools(task));
    const [passed, checks] = verifyDelivery(pkg);
    const attestation = isOpen(task) ? await this.attest(task, evidenceHash(pkg), passed) : null;
    if (passed) await this.learn(task, output);
    const [allowed, reason] = await this.gate(task, pkg);
    const settlement = allowed ? await this.pay(task) : null;
    // Only a verdict that is on the chain gives the money back: when it cannot be read, a person looks at it.
    const refund = isOpen(task) && !allowed && !passed && isRecorded(attestation) ? await this.giveBack(task) : null;
    return {
      ...hireOf(task),
      evidence: {
        hash: evidenceHash(pkg).toString('hex'),
        verdict: passed ? 'passed' : 'failed',
        checks,
        attestation,
        gate: { allowed, reason },
        contract: process.env.EVIDENCE_CONTRACT || null,
      },
      settlement,
      refund,
    };
  }

  private async attest(task: TaskRecord, hash: Buffer, passed: boolean): Promise<Attesting | null> {
    const key = this.orchestrator.settlementKeypair();
    if (!key) return null;
    const write = async () => {
      // The agent of the verdict is the one the escrow will pay.
      const entry = await this.escrow.getEscrowStatus(escrowId(task));
      return this.evidence.attest(key, task.task_id, String(entry.agent ?? key.publicKey()), hash, passed);
    };
    const written = await write().catch((error: unknown) => {
      this.logger.error(`Could not attest ${task.task_id}: ${errorMessage(error)}`);
      return { hash: null, status: error instanceof EvidenceNotConfigured ? 'NOT_CONFIGURED' : 'ERROR' };
    });
    return { status: written.status, tx: written.hash };
  }

  private gate(task: TaskRecord, pkg: EvidencePackage): Promise<[boolean, string]> {
    if (!isOpen(task)) return Promise.resolve([false, 'there is no money waiting for this job']);
    return this.evidence.settlementAllowed(task.task_id, pkg);
  }

  /** What went well makes the agent come first in similar jobs. Once per job. */
  private async learn(task: TaskRecord, output: string): Promise<void> {
    if (pyTruthy(task.hebbian_reinforced)) return;
    const knowledge = await this.knowledge.load();
    const capabilities = Array.isArray(task.agent_capabilities) ? (task.agent_capabilities as string[]) : [];
    const agent = String(task.agent_handle ?? '');
    await reinforceHebbian(knowledge, capabilities.join(' '), agent);
    await storeOutput(knowledge, String(task.task ?? ''), agent, output, capabilities);
    await this.records.update(task.task_id, { hebbian_reinforced: true });
  }

  private async pay(task: TaskRecord): Promise<Settlement | null> {
    if (!this.settlements.enabled) return null;
    const settlement = await this.settlements.settle(escrowId(task), await this.cost(task));
    if (!settlement) return null;
    await this.records.update(task.task_id, { settled: 1 });
    task.settled = 1;
    return settlement;
  }

  /** What the work really cost, or the price of the agent for each tool it used when nobody measured it. */
  private async cost(task: TaskRecord): Promise<number> {
    const measured = await this.mcp.costOf(String(task.context_id ?? task.task_id));
    // Without an answer nothing is paid now: it is tried again the next time.
    if (!measured) return 0;
    if (measured.total_stroops) return measured.total_stroops;
    const tool = await this.registry.find(String(task.agent_handle ?? ''));
    return (tool?.rate_stroops ?? 0) * Math.max(calledTools(task).length, 1);
  }

  private async giveBack(task: TaskRecord): Promise<Refund | null> {
    const refund = await this.settlements.refund(escrowId(task));
    if (refund?.status !== 'SUCCESS') return refund;
    const refunded = { refunded: 1, status: 'refunded' };
    await this.records.update(task.task_id, { ...refunded, refund_tx_hash: refund.tx ?? '', refund_reason: 'evidence_attestation_failed' });
    Object.assign(task, refunded);
    return refund;
  }
}

/** A job paid for with a deposit made apart has the escrow under the id of that deposit. */
const escrowId = (task: TaskRecord) => String(task.escrow_task_id || task.task_id);

const isOpen = (task: TaskRecord) => Boolean(task.escrow_tx) && !pyTruthy(task.settled) && !pyTruthy(task.refunded);

const isRecorded = (attestation: Attesting | null) => attestation?.status === 'SUCCESS' || attestation?.status === 'ALREADY_ATTESTED';

function calledTools(task: TaskRecord): unknown[] {
  const tools = (task.result as { called_tools?: unknown } | null)?.called_tools;
  return Array.isArray(tools) ? tools : [];
}
