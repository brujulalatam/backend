import { type AccessPolicy, defineEndpoint, doc } from '@brujula/http';
import { z } from 'zod';

export const WEBHOOKS = {
  path: 'webhooks',
  title: 'GitHub deliveries',
  description: 'What GitHub tells us about the repositories where Lyzard is installed. Its address is registered in the GitHub App, so it does not change.',
  root: 'v1/github/webhooks',
};

/** The signature covers the exact bytes, so the service checks it before it reads them. */
const GITHUB: AccessPolicy = {
  description: 'Only for GitHub: each delivery is signed with the secret of the App (`X-Hub-Signature-256`).',
  guards: [],
  errors: ['webhook_signature_invalid', 'not_configured'],
};

export const receiveDelivery = defineEndpoint({
  method: 'POST',
  path: '/',
  summary: 'Receive a delivery from GitHub',
  description: 'Each delivery is saved once and answered at once; the bot does the work later. Those of an installation nobody approved go no further.',
  access: GITHUB,
  answer: z.object({
    status: doc(z.enum(['queued', 'duplicate', 'ignored', 'not-approved', 'pong']), 'What was done with it.', 'queued'),
    jobId: doc(z.string().optional(), 'The job that will take care of it.', '1201'),
  }),
  success: 'accepted',
  message: 'Delivery received',
  errors: ['webhook_invalid'],
  headers: [
    { in: 'request', name: 'X-Hub-Signature-256', description: 'The signature of the body.' },
    { in: 'request', name: 'X-GitHub-Delivery', description: 'The id of the delivery: the same one is not handled twice.' },
    { in: 'request', name: 'X-GitHub-Event', description: 'What happened, such as `pull_request`.' },
  ],
});
