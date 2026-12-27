import { defineEndpoint, PUBLIC } from '@brujula/http';
import { AttestedSchema, DeliverableBody, TaskParams, VerificationSchema } from '@/modules/verifications/verifications.schemas';

export const VERIFICATIONS = {
  path: 'verifications',
  title: 'Verifications',
  description:
    'Check for yourself what Stellar says about a delivered job, without an account: the verdict of a task, or whether the deliverable you hold is the one that was checked.',
};

export const getVerification = defineEndpoint({
  method: 'GET',
  path: '/:task_id',
  summary: 'See the verdict of a task',
  description: 'Reads it from the contract, not from our database. A task nobody checked answers `attested: false`, not an error.',
  access: PUBLIC,
  params: TaskParams,
  answer: AttestedSchema,
  message: 'What Stellar says about the task',
  errors: ['not_configured', 'attestation_unreadable'],
});

export const verifyDeliverable = defineEndpoint({
  method: 'POST',
  path: '/',
  summary: 'Check a deliverable',
  description: 'Computes the hash of the deliverable you hold and compares it with the one on Stellar. What you send is not stored, and nothing is written.',
  access: PUBLIC,
  limit: '30/minute',
  body: DeliverableBody,
  answer: VerificationSchema,
  message: 'The deliverable was compared',
  errors: ['not_configured', 'attestation_unreadable'],
});
