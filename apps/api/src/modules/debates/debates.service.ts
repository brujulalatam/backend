import { Injectable, Logger } from '@nestjs/common';
import { ApiError } from '@brujula/http';
import type { PaidCall } from '@/access/paid.guard';
import { errorWithType } from '@/marketplace/common/py';
import { McpClient } from '@/marketplace/mcp/mcp-client';
import { Settlements } from '@/marketplace/x402/settlements';
import type { Debate } from '@/modules/debates/debates.interfaces';

/** 0.25 USDC, whatever the debate took. */
const DEBATE_STROOPS = 2_500_000;
const DEBATE_SECONDS = 180;

@Injectable()
export class DebatesService {
  private readonly logger = new Logger('Debates');

  constructor(
    private readonly mcp: McpClient,
    private readonly settlements: Settlements,
  ) {}

  async create({ escrowTaskId }: PaidCall, question: string): Promise<Debate> {
    const result = await this.mcp.executeTool('adr-moderator.debate', { question }, DEBATE_SECONDS).catch((error: unknown) => {
      this.logger.error(`The debate failed: ${errorWithType(error)}`);
      return null;
    });
    if (!result || typeof result !== 'object' || Array.isArray(result)) {
      throw new ApiError('agent_failed', { data: { refund: await this.settlements.refund(escrowTaskId), escrow_task_id: escrowTaskId || null } });
    }
    const settlement = await this.settlements.settle(escrowTaskId, DEBATE_STROOPS);
    return {
      question,
      result: result as Record<string, unknown>,
      escrow_task_id: escrowTaskId || null,
      settlement,
      settlement_status: settlement ? 'settled' : 'pending',
    };
  }
}
