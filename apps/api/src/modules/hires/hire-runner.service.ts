import { Injectable, Logger } from '@nestjs/common';
import { ApiError } from '@brujula/http';
import { errorWithType } from '@/marketplace/common/py';
import { McpClient } from '@/marketplace/mcp/mcp-client';
import type { TaskRecord } from '@/marketplace/store/task-records';
import { TaskRecords } from '@/marketplace/store/task-records';
import { TaskStore } from '@/marketplace/store/task-store';
import { EscrowPayments } from '@/marketplace/x402/escrow-payments';
import { HiresService } from '@/modules/hires/hires.service';
import type { EventStream } from '@/modules/shared/event-stream';

/** An agent that takes minutes and tells how it goes. */
const STREAMING_AGENT = 'adr-debate';

interface Work {
  output: string | null;
  contextId: string | null;
}

@Injectable()
export class HireRunner {
  private readonly logger = new Logger('HireRunner');

  constructor(
    private readonly hires: HiresService,
    private readonly records: TaskRecords,
    private readonly store: TaskStore,
    private readonly escrows: EscrowPayments,
    private readonly mcp: McpClient,
  ) {}

  /** Everything that can refuse, before the stream opens: the caller gets a normal answer. */
  async start(wallet: string, taskId: string): Promise<TaskRecord> {
    const task = await this.hires.own(wallet, taskId);
    await this.escrows.requireVerified(task, taskId, wallet, () => this.hires.priceOf(task));
    if (!(await this.store.startTask(taskId))) throw new ApiError('already_started');
    return task;
  }

  async run(task: TaskRecord, stream: EventStream): Promise<void> {
    const { task_id: taskId } = task;
    const agent = String(task.agent_handle ?? '');
    stream.send('log', 'The agent started', { agent });
    const working = agent === STREAMING_AGENT ? this.follow(task, stream) : this.ask(task, agent, stream);
    const work = await working.catch((error: unknown) => {
      this.logger.error(`${taskId}: ${agent} failed: ${errorWithType(error)}`);
      return null;
    });
    if (!work?.output) {
      await this.records.update(taskId, { status: 'failed' });
      return stream.fail('agent_failed', { agent });
    }
    await this.records.update(taskId, {
      status: 'complete',
      context_id: work.contextId,
      result: { final_response: work.output, called_tools: ['a2a'] },
    });
    stream.send('complete', 'The agent finished', { task_id: taskId });
  }

  private async ask(task: TaskRecord, agent: string, stream: EventStream): Promise<Work> {
    const answer = await this.mcp.sendA2aMessage(String(task.task ?? ''), { contextId: task.task_id, skillId: agent || null });
    stream.send('tool_call', 'The agent answered', { agent_task_id: answer.task_id });
    return { output: answer.output, contextId: answer.context_id };
  }

  /** Its progress carries the work itself, which is not checked or paid for yet: only that it moves is told. */
  private async follow(task: TaskRecord, stream: EventStream): Promise<Work> {
    const events = this.mcp.streamA2aMessage(String(task.task ?? ''), { contextId: task.task_id, skillId: STREAMING_AGENT });
    let result: DebateResult | null = null;
    for await (const { event, data } of events) {
      if (event === 'progress') stream.send('progress', 'The agent is working');
      if (event === 'result') result = data as DebateResult | null;
      if (event === 'error') throw new Error(JSON.stringify(data));
    }
    const parts = (result?.artifacts ?? []).flatMap((artifact) => artifact.parts ?? []).flatMap((part) => (part.text ? [part.text] : []));
    return { output: parts.join('\n\n') || null, contextId: result?.contextId ?? task.task_id };
  }
}

interface DebateResult {
  contextId?: string;
  artifacts?: { parts?: { text?: string }[] }[];
}
