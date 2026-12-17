import { Controller, Headers, HttpCode, Inject, Post, Req } from '@nestjs/common';
import type { CodeReviewConfig } from '@/config';
import { ApiError, badRequest, notConfigured } from '@/errors';
import type { ApiRequest } from '@/http';
import { CODE_REVIEW_CONFIG } from '@/tokens';
import { DeliveriesStore, type DeliveryOutcome } from '@/webhooks/deliveries.store';
import { verifySignature } from '@/webhooks/signature';

const DELIVERY_ID = /^[A-Za-z0-9-]{1,100}$/;
const EVENT_NAME = /^[a-z_]{1,64}$/;

/** Reads the delivery's JSON: GitHub sends it as is, or as `payload=` in a form when the App is set up that way. */
function parsePayload(raw: Buffer, contentType: string | undefined): Record<string, unknown> {
  const text = raw.toString('utf8');
  const json = (contentType ?? '').includes('application/x-www-form-urlencoded') ? new URLSearchParams(text).get('payload') ?? '' : text;
  const parsed: unknown = JSON.parse(json);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
  return parsed as Record<string, unknown>;
}

/**
 * `POST /v1/github/webhooks`: GitHub's deliveries for the Lyzard App. Verified, stored once per
 * `X-GitHub-Delivery`, turned into a `github.event` job, answered at once; the bot does the work.
 */
@Controller('v1/github')
export class GitHubWebhooksController {
  constructor(
    @Inject(CODE_REVIEW_CONFIG) private readonly config: CodeReviewConfig,
    private readonly deliveries: DeliveriesStore,
  ) {}

  @Post('webhooks')
  @HttpCode(202)
  async receive(
    @Req() request: ApiRequest,
    @Headers('x-hub-signature-256') signature: string | undefined,
    @Headers('x-github-delivery') deliveryId: string | undefined,
    @Headers('x-github-event') event: string | undefined,
  ): Promise<DeliveryOutcome | { status: 'pong' }> {
    if (!this.config.webhookSecret) throw notConfigured();
    const raw = request.rawBody;
    if (!raw) throw badRequest('missing-body');
    if (!verifySignature(this.config.webhookSecret, raw, signature)) throw new ApiError(401, 'invalid-signature');
    if (!deliveryId || !DELIVERY_ID.test(deliveryId) || !event || !EVENT_NAME.test(event)) throw badRequest('missing-delivery-headers');
    if (event === 'ping') return { status: 'pong' };
    let payload: Record<string, unknown>;
    try {
      payload = parsePayload(raw, request.headers['content-type']);
    } catch {
      throw badRequest('invalid-payload');
    }
    return this.deliveries.receive({ id: deliveryId, event, payload });
  }
}
