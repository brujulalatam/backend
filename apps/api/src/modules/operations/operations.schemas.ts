import { doc, isoTime, pageQuery } from '@brujula/http';
import { z } from 'zod';
import type { Operation, OperationSummary } from '@/modules/operations/operations.interfaces';
import { WALLET_EXAMPLE } from '@/modules/shared/fields';

export const OperationParams = z.object({ id: doc(z.string().regex(/^\d{1,18}$/), 'The id of the operation.', '1042') });

const time = (description: string) => doc(z.iso.datetime({ offset: true }), description, '2026-12-27T14:05:00.000Z');

const FILTERS = {
  operation: doc(z.string().trim().max(120), 'Only this operation.', 'payments.create').optional(),
  caller: doc(z.string().trim().max(120), 'Only what this wallet or person did.', WALLET_EXAMPLE).optional(),
  target: doc(z.string().trim().max(300), 'Only what was done to this.', 'pay-3f9c1b2a7d454e0f9a3f').optional(),
  code: doc(z.string().trim().max(80), 'Only what ended with this code.', 'wrong_state').optional(),
  failed: doc(z.stringbool(), '`true`: only what failed. `false`: only what went well.', true).optional(),
  since: time('From this moment.').optional(),
  until: time('Up to this moment.').optional(),
};

export const OperationsQuery = pageQuery(200, 50).extend(FILTERS);
export const SummaryQuery = z.object(FILTERS);

export const OperationSchema = z
  .object({
    id: doc(z.string(), 'Its id.', '1042'),
    request_id: doc(z.string(), 'The `X-Request-Id` of the answer.', '6f1c2b7e-0d3a-4f58-9a41-2f6f0c1f9b7d'),
    operation: doc(z.string(), 'What was done.', 'payments.create'),
    method: doc(z.string(), 'With which method.', 'POST'),
    caller: doc(
      z.object({
        kind: doc(z.enum(['wallet', 'person', 'bot']), 'What it was.', 'wallet'),
        id: doc(z.string(), 'Its address, or its GitHub id.', WALLET_EXAMPLE),
      }),
      'Who did it, or null when it did not say.',
    ).nullable(),
    target: doc(z.string().nullable(), 'What it was done to.', 'pay-3f9c1b2a7d454e0f9a3f'),
    status: doc(z.number().int(), 'The HTTP status.', 201),
    code: doc(z.string(), 'The code of the answer.', 'created'),
    duration_ms: doc(z.number().int(), 'How long it took, in milliseconds.', 184),
    at: isoTime('When.'),
  })
  .meta({ id: 'Operation' }) satisfies z.ZodType<Operation>;

export const OperationSummariesSchema = z
  .object({
    items: doc(
      z.array(
        z.object({
          operation: doc(z.string(), 'What was done.', 'payments.create'),
          calls: doc(z.number().int(), 'How many times.', 320),
          failed: doc(z.number().int(), 'How many failed.', 4),
          average_ms: doc(z.number(), 'How long it takes, in milliseconds.', 184),
          slowest_ms: doc(z.number().int(), 'The slowest, in milliseconds.', 2_140),
          last_at: isoTime('The last time.'),
        }),
      ),
      'One for each operation, the most used first.',
    ),
  })
  .meta({ id: 'OperationSummaries' }) satisfies z.ZodType<{ items: OperationSummary[] }>;
