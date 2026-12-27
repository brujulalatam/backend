import { doc, identifier } from '@brujula/http';
import { z } from 'zod';
import { SettlementSchema } from '@/modules/hires/hires.schemas';
import type { MessageAnswer } from '@/modules/messages/messages.interfaces';
import { task, taskId } from '@/modules/shared/fields';

export const MessageBody = z.strictObject({
  task: task(200_000),
  context_id: identifier(/^[A-Za-z0-9._:-]{1,128}$/, 'The conversation to go on with: the `context_id` of an answer, or an id of your own.', 'budget-2027').optional(),
});

export const MessageAnswerSchema = z
  .object({
    output: doc(z.string(), 'What the agent wrote, as markdown.', '## Fees of three wallets…'),
    context_id: doc(z.string().nullable(), 'Send it with the next message to go on with the same conversation. Only your wallet can.', 'budget-2027'),
    agent_task_id: doc(z.string(), 'The id the agent gave to this work.', '8c1e…'),
    agent_status: doc(z.string(), 'How the agent says it ended.', 'completed'),
    escrow_task_id: taskId.nullable(),
    settlement: doc(SettlementSchema, 'The payment made just now, or null.').nullable(),
    settlement_status: doc(z.enum(['settled', 'pending']), '`pending` when there was no escrow, or it could not be paid yet.', 'settled'),
  })
  .meta({ id: 'MessageAnswer' }) satisfies z.ZodType<MessageAnswer>;
