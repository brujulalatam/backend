import { doc, link } from '@brujula/http';
import { z } from 'zod';
import { transactionHash } from '@/modules/shared/fields';
import type { SentTransaction } from '@/modules/transactions/transactions.interfaces';

export const SentTransactionSchema = z
  .object({
    hash: transactionHash('Its hash.'),
    contract: doc(z.enum(['escrow', 'registry']), 'Which contract it called.', 'escrow'),
    function: doc(z.string(), 'What it did.', 'create_escrow'),
    result: doc(z.unknown(), 'What the contract returned, or null.', null),
    tx_url: link('It, in an explorer.'),
  })
  .meta({ id: 'SentTransaction' }) satisfies z.ZodType<SentTransaction>;
