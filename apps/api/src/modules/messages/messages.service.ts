import { createHash } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { ApiError } from '@brujula/http';
import type { PaidCall } from '@/access/paid.guard';
import { errorWithType, uuidHex } from '@/marketplace/common/py';
import { McpClient } from '@/marketplace/mcp/mcp-client';
import { formatOutput } from '@/marketplace/output/format';
import { Settlements } from '@/marketplace/x402/settlements';
import type { MessageAnswer } from '@/modules/messages/messages.interfaces';

/** 0.10 USDC, whatever the message took. */
const MESSAGE_STROOPS = 1_000_000;
const MESSAGE_SECONDS = 120;

@Injectable()
export class MessagesService {
  private readonly logger = new Logger('Messages');

  constructor(
    private readonly mcp: McpClient,
    private readonly settlements: Settlements,
  ) {}

  async send({ wallet, escrowTaskId }: PaidCall, { task, context_id }: { task: string; context_id?: string }): Promise<MessageAnswer> {
    if (context_id && !wallet) throw new ApiError('wallet_session_required');
    // Agents know a conversation by its id alone. With the wallet in it, nobody can reach another's by guessing.
    const prefix = wallet && `${createHash('sha256').update(`a2a-context\n${wallet}`).digest('hex').slice(0, 24)}:`;
    const contextId = wallet ? prefix + (context_id ?? uuidHex()) : null;
    const answer = await this.mcp.sendA2aMessage(task, { contextId, timeout: MESSAGE_SECONDS }).catch((error: unknown) => {
      this.logger.error(`The message failed: ${errorWithType(error)}`);
      return null;
    });
    if (!answer?.output) {
      throw new ApiError('agent_failed', { data: { refund: await this.settlements.refund(escrowTaskId), escrow_task_id: escrowTaskId || null } });
    }
    const settlement = await this.settlements.settle(escrowTaskId, MESSAGE_STROOPS);
    return {
      output: String(formatOutput(answer.output)),
      context_id: prefix && answer.context_id?.startsWith(prefix) ? answer.context_id.slice(prefix.length) : answer.context_id,
      agent_task_id: answer.task_id,
      agent_status: answer.status,
      escrow_task_id: escrowTaskId || null,
      settlement,
      settlement_status: settlement ? 'settled' : 'pending',
    };
  }
}
