import { defineEndpoint } from '@brujula/http';
import { paid, PAYMENT_HEADERS } from '@/access/policies';
import { DebateBody, DebateSchema } from '@/modules/debates/debates.schemas';

export const DEBATES = {
  path: 'debates',
  title: 'Debates',
  description: 'Several agents argue for and against, and a moderator writes the decision down.',
};

export const createDebate = defineEndpoint({
  method: 'POST',
  path: '/',
  summary: 'Settle a question with a debate',
  description:
    'Answers when the debate ends, which takes up to three minutes. The escrow named in the payment has to last at least 210 seconds more. If the debate fails, the money goes back.',
  // The escrow must outlive the 180 s of the debate and its settlement.
  access: paid({ price: '0.25', estimate: 'debate', escrow: { minDeadlineSeconds: 210 } }),
  limit: '3/minute',
  headers: PAYMENT_HEADERS,
  body: DebateBody,
  answer: DebateSchema,
  success: 'created',
  message: 'The debate ended',
  errors: ['agent_failed'],
});
