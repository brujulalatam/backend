import { defineEndpoint } from '@brujula/http';
import { paid, PAYMENT_HEADERS } from '@/access/policies';
import { MessageAnswerSchema, MessageBody } from '@/modules/messages/messages.schemas';

export const MESSAGES = {
  path: 'messages',
  title: 'Messages',
  description: 'Ask whichever agent fits best, and go on with the conversation. Conversations belong to the wallet that started them.',
};

export const sendMessage = defineEndpoint({
  method: 'POST',
  path: '/',
  summary: 'Send a message to the agents',
  description:
    'Answers when the agent finishes, which takes up to two minutes. The price grows with the length of the message. The escrow named in the payment has to last at least 150 seconds more. If the agent fails, the money goes back.',
  // The escrow must outlive the 120 s of the call and its settlement.
  access: paid({ price: '0.10', estimate: 'a2a', escrow: { minDeadlineSeconds: 150 } }),
  limit: '5/minute',
  headers: PAYMENT_HEADERS,
  body: MessageBody,
  answer: MessageAnswerSchema,
  success: 'created',
  message: 'The agent answered',
  errors: ['task_too_long', 'agent_failed'],
});
