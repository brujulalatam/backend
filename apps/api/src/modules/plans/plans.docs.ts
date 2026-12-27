import { APPROVED_PERSON } from '@brujula/code-review';
import { defineEndpoint } from '@brujula/http';
import { PlanBody, PlanResultSchema, RevisionBody } from '@/modules/plans/plans.schemas';

export const PLANS = {
  path: 'plans',
  title: 'Project plans',
  description:
    'Turns an idea into a project plan with milestones, tasks, risks and what is still open. Plans are not stored: keep the one you get, and send it back to change it.',
};

export const createPlan = defineEndpoint({
  method: 'POST',
  path: '/',
  summary: 'Plan a project',
  description: 'An agent writes the plan, which takes about a minute and up to five. Each person has a number of plans per hour, revisions included.',
  access: APPROVED_PERSON,
  body: PlanBody,
  answer: PlanResultSchema,
  success: 'created',
  message: 'Plan ready',
  errors: ['plan_limit_reached', 'agent_failed', 'agent_timeout'],
});

export const revisePlan = defineEndpoint({
  method: 'POST',
  path: '/revisions',
  summary: 'Change a plan',
  description: 'Writes the next version from what you say about this one. The version you sent does not change, so both can be compared.',
  access: APPROVED_PERSON,
  body: RevisionBody,
  answer: PlanResultSchema,
  success: 'created',
  message: 'New version ready',
  errors: ['plan_limit_reached', 'agent_failed', 'agent_timeout'],
});
