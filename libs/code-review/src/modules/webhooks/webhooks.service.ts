import { Inject, Injectable } from '@nestjs/common';
import { ApiError, parseJson } from '@brujula/http';
import type { CodeReviewConfig } from '@/config';
import type { DeliveryHeaders, WebhookAnswer } from '@/modules/webhooks/webhooks.interfaces';
import { CODE_REVIEW_CONFIG } from '@/tokens';
import { DeliveriesStore } from '@/webhooks/deliveries.store';
import { verifySignature } from '@/webhooks/signature';

const DELIVERY_ID = /^[A-Za-z0-9-]{1,100}$/;
const EVENT_NAME = /^[a-z_]{1,64}$/;

@Injectable()
export class WebhooksService {
  constructor(
    @Inject(CODE_REVIEW_CONFIG) private readonly config: CodeReviewConfig,
    private readonly deliveries: DeliveriesStore,
  ) {}

  /** `body` is what came over the wire, byte by byte, and `parsed` the same once read. */
  async receive({ signature, id = '', event = '' }: DeliveryHeaders, body: Buffer | undefined, parsed: unknown): Promise<WebhookAnswer> {
    if (!this.config.webhookSecret) throw new ApiError('not_configured');
    if (!body) throw new ApiError('webhook_invalid');
    if (!verifySignature(this.config.webhookSecret, body, signature)) throw new ApiError('webhook_signature_invalid');
    if (!DELIVERY_ID.test(id) || !EVENT_NAME.test(event)) throw new ApiError('webhook_invalid');
    if (event === 'ping') return { status: 'pong' };
    return this.deliveries.receive({ id, event, payload: payloadOf(parsed) });
  }
}

/** GitHub sends the JSON as it is, or inside the `payload` field of a form when the App is set up that way. */
function payloadOf(parsed: unknown): Record<string, unknown> {
  const form = (parsed as { payload?: unknown } | null)?.payload;
  const payload: unknown = typeof form === 'string' ? parseJson(form) : parsed;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new ApiError('webhook_invalid');
  return payload as Record<string, unknown>;
}
