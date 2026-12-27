import { Inject, Injectable, Logger } from '@nestjs/common';
import { ApiError } from '@brujula/http';
import { errorWithType, nowSeconds } from '@/marketplace/common/py';
import { MARKETPLACE_SETTINGS, type MarketplaceSettings } from '@/marketplace/config/settings';
import { DeliveryService } from '@/marketplace/escrow-v2/delivery.service';
import { EscrowEventIndexer } from '@/marketplace/escrow-v2/event-indexer';
import { McpClient } from '@/marketplace/mcp/mcp-client';
import { EscrowV2Store, type Job } from '@/marketplace/store/escrow-v2-store';
import { EscrowsService, fromContract } from '@/modules/escrows/escrows.service';
import type { EventStream } from '@/modules/shared/event-stream';
import { explorer } from '@/modules/shared/explorer';

export interface EscrowWork {
  job: Job;
  /** The ones that have not delivered yet. */
  agents: string[];
}

@Injectable()
export class EscrowRunner {
  private readonly logger = new Logger('EscrowRunner');

  constructor(
    private readonly escrows: EscrowsService,
    private readonly store: EscrowV2Store,
    private readonly mcp: McpClient,
    private readonly delivery: DeliveryService,
    private readonly indexer: EscrowEventIndexer,
    @Inject(MARKETPLACE_SETTINGS) private readonly settings: MarketplaceSettings,
  ) {}

  /** Everything that can refuse, before the stream opens: the caller gets a normal answer. */
  async start(wallet: string, taskId: string): Promise<EscrowWork> {
    const job = await this.store.getJob(taskId);
    if (!job) throw new ApiError('escrow_not_found');
    const record = await this.escrows.onChain(taskId);
    if (!record) throw new ApiError('escrow_not_on_chain');
    const escrow = fromContract(taskId, record);
    if (escrow.client !== wallet) throw new ApiError('escrow_not_yours');
    if (escrow.status !== 'Funded') throw new ApiError('escrow_closed', { data: { escrow_status: escrow.status } });
    if (escrow.deadline_unix <= nowSeconds()) throw new ApiError('deadline_passed');
    if (!(await this.store.moveJob(taskId, ['awaiting_funding', 'failed'], 'running'))) throw new ApiError('already_started');
    return { job, agents: escrow.shares.filter((share) => !share.evidence_hash).map((share) => share.agent) };
  }

  async run({ job, agents }: EscrowWork, stream: EventStream): Promise<void> {
    let delivered = 0;
    for (const agent of agents) {
      stream.send('log', `${agent} started`, { agent });
      const done = await this.deliver(job, agent, stream).catch((error: unknown) => {
        this.logger.error(`${job.task_id}: ${agent} failed: ${errorWithType(error)}`);
        return false;
      });
      if (done) delivered++;
      else stream.send('log', `${agent} did not deliver`, { agent, delivered: false });
    }
    const complete = delivered === agents.length;
    await this.store.moveJob(job.task_id, ['running'], complete ? 'delivered' : 'failed');
    void this.indexer.runCycle();
    if (!complete) return stream.fail('agent_failed', { delivered, expected: agents.length });
    stream.send('complete', 'Every agent delivered', { delivered, expected: agents.length });
  }

  private async deliver({ task_id: taskId, task_text: brief }: Job, agent: string, stream: EventStream): Promise<boolean> {
    const { output, status } = await this.mcp.sendA2aMessage(brief, { contextId: `${taskId}:${agent}`, skillId: agent });
    if (!output) throw new Error(`it returned nothing (${status})`);
    stream.send('log', `${agent} finished: writing its evidence on Stellar`, { agent });
    const { submit, evidence_hash, verdict } = await this.delivery.deliver({ taskId, handle: agent, brief, output, calledTools: ['a2a'] });
    if (submit.status !== 'SUCCESS') throw new Error(`its evidence was not written: ${submit.status} ${submit.error ?? ''}`);
    const tx_url = explorer(this.settings.stellar.network).tx(submit.hash);
    stream.send('delivered', `${agent} delivered`, { agent, evidence_hash, verdict, submit_tx: submit.hash, submit_tx_url: tx_url });
    return true;
  }
}
