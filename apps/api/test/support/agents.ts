import { EscrowClient } from '@/marketplace/stellar/escrow';
import { TaskRecords } from '@/marketplace/store/task-records';
import { X402Service } from '@/marketplace/x402/x402.service';
import { type Harness, json, newWallet } from '@test/support/app';
import { vi } from 'vitest';

/** The agents of a test: what mcp-meta answers for them, their jobs, and the payments they get. */
export const A2A = 'http://mcp.test/a2a';
export const A2A_STREAM = 'http://mcp.test/a2a/stream';

/** What an agent answers to a message, in its protocol. */
export const agentAnswer = ({ texts = ['Done'], state = 'completed', contextId = 'ctx-1' as string | null } = {}): Response =>
  json({
    jsonrpc: '2.0',
    id: 1,
    result: {
      id: 'agent-task-1',
      status: { state },
      artifacts: [{ parts: texts.map((text) => ({ kind: 'text', text })) }],
      ...(contextId === null ? {} : { contextId }),
    },
  });

/** The words and options of a message this server sent to an agent. */
export function messageOf(init: RequestInit) {
  const { params, ...rest } = JSON.parse(String(init.body)) as { params?: Message } & Message;
  const message = params ?? rest;
  return { text: message.message.parts[0]!.text, contextId: message.contextId, skillId: message.metadata?.skillId };
}

interface Message {
  message: { parts: { text: string }[] };
  contextId?: string;
  metadata?: { skillId?: string };
}

/** A job that already exists, for a wallet nobody else has. */
export async function seedJob(h: Harness, taskId: string, fields: Record<string, unknown> = {}): Promise<string> {
  const wallet = newWallet();
  await h.app.get(TaskRecords).save(taskId, {
    task_id: taskId,
    wallet_address: wallet,
    agent_handle: 'writer',
    agent_capabilities: ['writing'],
    task: 'Write a short note',
    status: 'pending',
    result: null,
    ...fields,
  });
  return wallet;
}

/** Whatever payment arrives was made by `payer`. */
export function paidBy(h: Harness, payer: string): void {
  let count = 0;
  vi.spyOn(h.app.get(X402Service), 'callFacilitatorVerify').mockImplementation(async () => {
    count += 1;
    return { success: true, txHash: `tx-${count}`, nonce: `tx-${count}`, wallet_address: payer };
  });
}

export const paymentFor = (escrowTaskId = '') => ({
  'payment-signature': Buffer.from(JSON.stringify({ txHash: 'ignored', task_id: escrowTaskId })).toString('base64'),
});

type EscrowEntry = Awaited<ReturnType<EscrowClient['getEscrowStatus']>>;

/** The previous escrow contract: what it holds, and what is done to it. */
export function fakeEscrow(h: Harness, entry: Record<string, unknown>) {
  const client = h.app.get(EscrowClient);
  const done = (hash: string) => ({ hash, status: 'SUCCESS', error: null });
  return {
    status: vi.spyOn(client, 'getEscrowStatus').mockResolvedValue(entry as EscrowEntry),
    settle: vi.spyOn(client, 'settleEscrow').mockResolvedValue(done('c'.repeat(64))),
    settleTeam: vi.spyOn(client, 'settleTeamEscrow').mockResolvedValue(done('d'.repeat(64))),
    refund: vi.spyOn(client, 'refundEscrow').mockResolvedValue(done('e'.repeat(64))),
  };
}

export const words = (count: number) => Array.from({ length: count }, (_, index) => `word${index}`).join(' ');
