import { describe, expect, it } from 'vitest';
import type { DeliveriesStore } from '@/webhooks/deliveries.store';
import type { Delivery } from '@/webhooks/events';
import { signBody } from '@/webhooks/signature';
import { GitHubWebhooksController } from '@/webhooks/webhooks.controller';
import { errorOf, fakeRequest, testConfig } from '@test/helpers';

function setup(config = testConfig()) {
  const received: Delivery[] = [];
  const deliveries = { receive: async (delivery: Delivery) => (received.push(delivery), { status: 'queued', jobId: '1' }) } as unknown as DeliveriesStore;
  return { controller: new GitHubWebhooksController(config, deliveries), received };
}

const raw = Buffer.from(JSON.stringify({ action: 'opened', repository: { full_name: 'acme/app' } }));
const request = (body = raw) => fakeRequest({ 'content-type': 'application/json' }, { rawBody: body });

describe('POST /v1/github/webhooks', () => {
  it('stores a signed delivery', async () => {
    const { controller, received } = setup();
    expect(await controller.receive(request(), signBody('webhook-secret', raw), 'd-1', 'pull_request')).toEqual({ status: 'queued', jobId: '1' });
    expect(received[0]).toMatchObject({ id: 'd-1', event: 'pull_request', payload: { action: 'opened' } });
  });

  it('refuses a bad signature before reading anything', async () => {
    const { controller, received } = setup();
    expect(await errorOf(() => controller.receive(request(), signBody('wrong', raw), 'd-1', 'pull_request'))).toEqual({ status: 401, code: 'invalid-signature' });
    expect(received).toHaveLength(0);
  });

  it('answers pings without storing them', async () => {
    const { controller, received } = setup();
    expect(await controller.receive(request(), signBody('webhook-secret', raw), 'd-2', 'ping')).toEqual({ status: 'pong' });
    expect(received).toHaveLength(0);
  });

  it('needs the delivery headers and a JSON object', async () => {
    const { controller } = setup();
    expect(await errorOf(() => controller.receive(request(), signBody('webhook-secret', raw), undefined, 'pull_request'))).toEqual({ status: 400, code: 'missing-delivery-headers' });
    const bad = Buffer.from('[1]');
    expect(await errorOf(() => controller.receive(request(bad), signBody('webhook-secret', bad), 'd-3', 'pull_request'))).toEqual({ status: 400, code: 'invalid-payload' });
  });

  it('accepts form-encoded deliveries', async () => {
    const { controller, received } = setup();
    const form = Buffer.from(`payload=${encodeURIComponent(raw.toString())}`);
    const formRequest = fakeRequest({ 'content-type': 'application/x-www-form-urlencoded' }, { rawBody: form });
    await controller.receive(formRequest, signBody('webhook-secret', form), 'd-4', 'pull_request');
    expect(received[0]?.payload).toMatchObject({ action: 'opened' });
  });

  it('answers 503 without GITHUB_WEBHOOK_SECRET', async () => {
    const { controller } = setup(testConfig({ webhookSecret: null }));
    expect(await errorOf(() => controller.receive(request(), 'sha256=x', 'd-1', 'pull_request'))).toEqual({ status: 503, code: 'not-configured' });
  });
});
