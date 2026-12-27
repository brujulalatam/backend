import type { DeliveryOutcome } from '@/webhooks/deliveries.store';

/** The headers GitHub sends with each delivery. */
export interface DeliveryHeaders {
  signature?: string;
  id?: string;
  event?: string;
}

export type WebhookAnswer = DeliveryOutcome | { status: 'pong' };
