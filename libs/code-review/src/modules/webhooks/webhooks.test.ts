import { afterEach, describe, expect, it } from 'vitest';
import { testApi, type TestApi, type TestApiOptions } from '@test/app';
import { WEBHOOK_SECRET } from '@test/helpers';
import { DeliveriesStore } from '@/webhooks/deliveries.store';
import type { Delivery } from '@/webhooks/events';
import { signBody } from '@/webhooks/signature';

const opened = JSON.stringify({ action: 'opened', repository: { full_name: 'acme/app' } });

describe('POST /v1/github/webhooks', () => {
  let api: TestApi;
  let received: Delivery[] = [];
  afterEach(() => api.close());

  async function setup(options: TestApiOptions = {}) {
    received = [];
    const receive = async (delivery: Delivery) => (received.push(delivery), { status: 'queued', jobId: '1' });
    api = await testApi({ replace: [[DeliveriesStore, { receive }]], ...options });
  }
  const send = (body: string, { event = 'pull_request', id = 'd-1', secret = WEBHOOK_SECRET, type = 'application/json' } = {}) =>
    api.call('POST /v1/github/webhooks', {
      body,
      headers: { 'content-type': type, 'x-github-event': event, 'x-github-delivery': id, 'x-hub-signature-256': signBody(secret, Buffer.from(body)) },
    });

  it('saves a signed delivery', async () => {
    await setup();
    expect(await send(opened)).toMatchObject({ status: 202, code: 'accepted', data: { status: 'queued', jobId: '1' } });
    expect(received[0]).toMatchObject({ id: 'd-1', event: 'pull_request', payload: { action: 'opened' } });
    expect(api.recorded).toMatchObject([{ status: 202, caller: null }]);
  });

  it('refuses a wrong signature without reading anything', async () => {
    await setup();
    expect(await send(opened, { secret: 'wrong' })).toMatchObject({ status: 401, code: 'webhook_signature_invalid' });
    expect(received).toHaveLength(0);
  });

  it('answers a ping without saving it', async () => {
    await setup();
    expect((await send(opened, { event: 'ping' })).data).toEqual({ status: 'pong' });
    expect(received).toHaveLength(0);
  });

  it('needs the headers of the delivery and a JSON object', async () => {
    await setup();
    expect(await send(opened, { id: 'not valid' })).toMatchObject({ status: 400, code: 'webhook_invalid' });
    expect(await send(opened, { event: 'NOT-ONE' })).toMatchObject({ status: 400, code: 'webhook_invalid' });
    expect(await send('[1]')).toMatchObject({ status: 400, code: 'webhook_invalid' });
    expect(await send('payload=no', { type: 'application/x-www-form-urlencoded' })).toMatchObject({ status: 400, code: 'webhook_invalid' });
  });

  it('reads a delivery that comes as a form', async () => {
    await setup();
    await send(`payload=${encodeURIComponent(opened)}`, { type: 'application/x-www-form-urlencoded' });
    expect(received[0]?.payload).toMatchObject({ action: 'opened' });
  });

  it('says it is not set up without GITHUB_WEBHOOK_SECRET', async () => {
    await setup({ config: { webhookSecret: null } });
    expect(await send(opened)).toMatchObject({ status: 503, code: 'not_configured' });
  });
});
