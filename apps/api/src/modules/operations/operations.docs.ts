import { ADMIN } from '@brujula/code-review';
import { defineEndpoint, pageSchema } from '@brujula/http';
import { OperationParams, OperationSchema, OperationsQuery, OperationSummariesSchema, SummaryQuery } from '@/modules/operations/operations.schemas';

export const OPERATIONS = {
  path: 'operations',
  title: 'Operations',
  description:
    'The record of what was done with this API: who, what, when and how it ended. It never has what was sent or answered. What changed something is kept for 90 days, and what was only read for 7.',
};

export const listOperations = defineEndpoint({
  method: 'GET',
  path: '/',
  summary: 'See the operations',
  description: 'Newest first. An operation shows up a couple of seconds after it happened.',
  access: ADMIN,
  query: OperationsQuery,
  answer: pageSchema(OperationSchema),
  message: 'The operations',
});

export const summarizeOperations = defineEndpoint({
  method: 'GET',
  path: '/summary',
  summary: 'See how each operation goes',
  description: 'How many times each one was called, how many failed and how long it takes.',
  access: ADMIN,
  query: SummaryQuery,
  answer: OperationSummariesSchema,
  message: 'How each operation goes',
});

export const getOperation = defineEndpoint({
  method: 'GET',
  path: '/:id',
  summary: 'See an operation',
  description: 'One of them.',
  access: ADMIN,
  params: OperationParams,
  answer: OperationSchema,
  message: 'The operation',
  errors: ['not_found'],
});
