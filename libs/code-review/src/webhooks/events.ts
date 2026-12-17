import type { EnqueueInput } from '@/queue/queue.service';

/** The job type of a GitHub delivery; the bot routes it into per-PR jobs. */
export const GITHUB_EVENT_JOB = 'github.event';

/** The events and actions Lyzard acts on (its webhook handlers); other deliveries are recorded only. */
export const HANDLED_EVENTS: Readonly<Record<string, readonly string[]>> = {
  pull_request: ['opened', 'reopened', 'synchronize', 'ready_for_review', 'unlabeled', 'closed', 'labeled'],
  check_run: ['requested_action', 'rerequested', 'completed'],
  installation: ['created'],
  installation_repositories: ['added'],
  issue_comment: ['created', 'edited'],
  pull_request_review_comment: ['created'],
  workflow_run: ['completed'],
};

export function isHandled(event: string, action: string | null): boolean {
  return action !== null && (HANDLED_EVENTS[event]?.includes(action) ?? false);
}

export interface Delivery {
  id: string;
  event: string;
  payload: Record<string, unknown>;
}

const field = (value: unknown, key: string): unknown =>
  value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined;

export function deliveryAction(payload: Record<string, unknown>): string | null {
  return typeof payload.action === 'string' ? payload.action : null;
}

export function deliveryRepository(payload: Record<string, unknown>): string | null {
  const name = field(payload.repository, 'full_name');
  return typeof name === 'string' ? name : null;
}

export function deliveryInstallation(payload: Record<string, unknown>): number | null {
  const id = field(payload.installation, 'id');
  return typeof id === 'number' ? id : null;
}

/**
 * The `github.event` job of a delivery. Deliveries of one repository are routed one at a time, in the
 * order they arrived, so follow-up jobs keep the order Lyzard's handlers gave them.
 */
export function eventJob(delivery: Delivery): EnqueueInput {
  const repository = deliveryRepository(delivery.payload);
  const installation = deliveryInstallation(delivery.payload);
  return {
    type: GITHUB_EVENT_JOB,
    serialKey: repository ? `event:${repository.toLowerCase()}` : installation ? `event:installation:${installation}` : null,
    payload: {
      event: delivery.event,
      action: deliveryAction(delivery.payload),
      deliveryId: delivery.id,
      installationId: installation,
      payload: delivery.payload,
    },
    maxAttempts: 5,
  };
}
