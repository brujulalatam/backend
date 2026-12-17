import { describe, expect, it } from 'vitest';
import { eventJob, isHandled } from '@/webhooks/events';
import { signBody, verifySignature } from '@/webhooks/signature';

const secret = 'webhook-secret';
const body = Buffer.from(JSON.stringify({ action: 'opened', number: 7 }));

describe('webhook signatures', () => {
  it('accepts the signature GitHub computes over the raw body', () => {
    expect(verifySignature(secret, body, signBody(secret, body))).toBe(true);
  });

  it('refuses another secret, a changed body and malformed headers', () => {
    expect(verifySignature(secret, body, signBody('other', body))).toBe(false);
    expect(verifySignature(secret, Buffer.from(`${body.toString()} `), signBody(secret, body))).toBe(false);
    expect(verifySignature(secret, body, undefined)).toBe(false);
    expect(verifySignature(secret, body, 'sha1=abc')).toBe(false);
    expect(verifySignature(secret, body, 'sha256=abcd')).toBe(false);
    expect(verifySignature(secret, body, `sha256=${'z'.repeat(64)}`)).toBe(false);
  });
});

describe('webhook events', () => {
  it('queues only the events and actions Lyzard handles', () => {
    expect(isHandled('pull_request', 'opened')).toBe(true);
    expect(isHandled('pull_request', 'edited')).toBe(false);
    expect(isHandled('issue_comment', 'created')).toBe(true);
    expect(isHandled('workflow_run', 'completed')).toBe(true);
    expect(isHandled('push', null)).toBe(false);
    expect(isHandled('star', 'created')).toBe(false);
  });

  it('routes the deliveries of one repository in order', () => {
    const job = eventJob({
      id: 'd-1',
      event: 'pull_request',
      payload: { action: 'opened', repository: { full_name: 'Acme/App' }, installation: { id: 42 } },
    });
    expect(job.type).toBe('github.event');
    expect(job.serialKey).toBe('event:acme/app');
    expect(job.payload).toMatchObject({ event: 'pull_request', action: 'opened', deliveryId: 'd-1', installationId: 42 });
    const install = eventJob({ id: 'd-2', event: 'installation', payload: { action: 'created', installation: { id: 9 } } });
    expect(install.serialKey).toBe('event:installation:9');
  });
});
