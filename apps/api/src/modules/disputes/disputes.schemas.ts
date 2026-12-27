import { doc, pageQuery } from '@brujula/http';
import { z } from 'zod';
import { DecisionNote } from '@/modules/payments/payments.schemas';
import { amountOrZero } from '@/modules/shared/fields';

export { PaymentParams as DisputeParams } from '@/modules/payments/payments.schemas';

export const DisputesQuery = pageQuery(100, 25).extend({
  state: doc(z.enum(['open', 'decided']).default('open'), '`open`: the ones to decide, oldest first. `decided`: the others, newest first.', 'open'),
});

export const DecisionBody = z.strictObject({
  client_amount_usdc: amountOrZero('How much goes back to the client. The agent gets the rest.'),
  note: DecisionNote,
});
