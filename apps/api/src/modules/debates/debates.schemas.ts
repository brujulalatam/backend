import { doc, text } from '@brujula/http';
import { z } from 'zod';
import type { Debate } from '@/modules/debates/debates.interfaces';
import { SettlementSchema } from '@/modules/hires/hires.schemas';
import { taskId } from '@/modules/shared/fields';

export const DebateBody = z.strictObject({
  question: text('What has to be decided.', 'Redis or Memcached for a session store?', 20_000),
});

export const DebateSchema = z
  .object({
    question: doc(z.string(), 'What had to be decided.', 'Redis or Memcached for a session store?'),
    result: doc(z.record(z.string(), z.unknown()), 'The decision record, with what each agent said.', { adr: { title: 'Use Redis for sessions' }, transcript: [] }),
    escrow_task_id: taskId.nullable(),
    settlement: doc(SettlementSchema, 'The payment made just now, or null.').nullable(),
    settlement_status: doc(z.enum(['settled', 'pending']), '`pending` when there was no escrow, or it could not be paid yet.', 'settled'),
  })
  .meta({ id: 'Debate' }) satisfies z.ZodType<Debate>;
