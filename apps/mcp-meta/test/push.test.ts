import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { defaultPushNotifierConfig, PushNotifier, validateWebhookURL, type HostResolver } from '@/a2a/push';
import { TaskState, type Task } from '@/a2a/types';

/** Resolves every name to a public address so the tests need no DNS (Go's tests used real lookups). */
const publicResolver: HostResolver = async (host) => (/^[\d.]+$/.test(host) || host.includes(':') ? [host] : ['93.184.215.14']);

function task(id: string, state = TaskState.Completed): Task {
  return { id, contextId: '', status: { state, timestamp: '' } };
}

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
});

async function serve(handler: (req: IncomingMessage, body: string, res: ServerResponse) => void): Promise<string> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => handler(req, Buffer.concat(chunks).toString('utf8'), res));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe('PushNotifier (Go: a2a/push_test.go)', () => {
  it('sets, gets and deletes configs', async () => {
    const n = new PushNotifier(defaultPushNotifierConfig(), null, { resolveHost: publicResolver });
    await n.setConfig('task-1', { url: 'http://example.com/hook' });
    expect(n.getConfig('task-1')?.url).toBe('http://example.com/hook');
    expect(n.getConfig('nonexistent')).toBeUndefined();
    n.deleteConfig('task-1');
    expect(n.getConfig('task-1')).toBeUndefined();
  });

  it('rejects an empty URL and a missing config', async () => {
    const n = new PushNotifier(defaultPushNotifierConfig());
    await expect(n.setConfig('task-1', { url: '' })).rejects.toThrow('push notifier: webhook url is required');
    await expect(n.setConfig('task-1', null)).rejects.toThrow('push notifier: webhook url is required');
  });

  it('delivers the task JSON', async () => {
    let received = '';
    const url = await serve((_req, body, res) => {
      received = body;
      res.writeHead(200).end();
    });
    const n = new PushNotifier({ maxRetries: 1, baseDelay: 1, maxDelay: 10, timeout: 5_000 });
    n.setConfigUnchecked('task-1', { url });
    await n.notify('task-1', task('task-1'));
    expect(JSON.parse(received).id).toBe('task-1');
  });

  it('sends the bearer token', async () => {
    let auth = '';
    const url = await serve((req, _body, res) => {
      auth = req.headers.authorization ?? '';
      res.writeHead(200).end();
    });
    const n = new PushNotifier({ maxRetries: 0, baseDelay: 0, maxDelay: 0, timeout: 5_000 });
    n.setConfigUnchecked('task-1', { url, token: 'my-secret-token' });
    await n.notify('task-1', task('task-1'));
    expect(auth).toBe('Bearer my-secret-token');
  });

  it('retries, then succeeds', async () => {
    let attempts = 0;
    const url = await serve((_req, _body, res) => {
      attempts++;
      res.writeHead(attempts <= 2 ? 500 : 200).end();
    });
    const n = new PushNotifier({ maxRetries: 3, baseDelay: 1, maxDelay: 5, timeout: 5_000 });
    n.setConfigUnchecked('task-1', { url });
    await n.notify('task-1', task('task-1'));
    expect(attempts).toBe(3);
  });

  it('fails after exhausting the retries', async () => {
    const url = await serve((_req, _body, res) => res.writeHead(500).end());
    const n = new PushNotifier({ maxRetries: 2, baseDelay: 1, maxDelay: 5, timeout: 5_000 });
    n.setConfigUnchecked('task-1', { url });
    await expect(n.notify('task-1', task('task-1'))).rejects.toThrow('push notifier: exhausted 2 retries: webhook returned status 500');
  });

  it('is a no-op without a config', async () => {
    await expect(new PushNotifier(defaultPushNotifierConfig()).notify('task-1', task('task-1'))).resolves.toBeUndefined();
  });

  it('rejects SSRF targets in setConfig', async () => {
    const n = new PushNotifier(defaultPushNotifierConfig());
    await expect(n.setConfig('task-1', { url: 'http://127.0.0.1:9876/health' })).rejects.toThrow(
      'push notifier: webhook URL resolves to private/internal IP 127.0.0.1 (blocked)',
    );
  });

  it('fails on an unreachable URL', async () => {
    const n = new PushNotifier({ maxRetries: 0, baseDelay: 0, maxDelay: 0, timeout: 100 });
    n.setConfigUnchecked('task-1', { url: 'http://127.0.0.1:1' });
    await expect(n.notify('task-1', task('task-1'))).rejects.toThrow(/^push notifier: exhausted 0 retries: post webhook: Post "http:\/\/127\.0\.0\.1:1": /);
  });

  it('backoff stays within the capped window', () => {
    const n = new PushNotifier({ maxRetries: 3, baseDelay: 500, maxDelay: 10_000, timeout: 1 });
    for (let attempt = 1; attempt < 8; attempt++) {
      const d = n.backoff(attempt);
      expect(d).toBeGreaterThanOrEqual(0);
      expect(d).toBeLessThan(Math.min(500 * 2 ** attempt, 10_000));
    }
  });
});

describe('validateWebhookURL (SSRF guard)', () => {
  it('rejects localhost and the metadata service', async () => {
    await expect(validateWebhookURL('http://127.0.0.1:9876/health')).rejects.toThrow('private/internal IP 127.0.0.1');
    await expect(validateWebhookURL('http://169.254.169.254/latest/')).rejects.toThrow('private/internal IP 169.254.169.254');
    await expect(validateWebhookURL('http://[::1]:80/')).rejects.toThrow('private/internal IP ::1');
  });

  it.each(['http://10.0.0.1:8080', 'http://192.168.1.1', 'http://172.16.0.1'])('rejects the private IP %s', async (u) => {
    await expect(validateWebhookURL(u)).rejects.toThrow('(blocked)');
  });

  it('accepts public URLs', async () => {
    await expect(validateWebhookURL('https://example.com/webhook', publicResolver)).resolves.toBeUndefined();
    await expect(validateWebhookURL('http://172.32.0.1/', publicResolver)).resolves.toBeUndefined();
  });

  it('blocks names that resolve to private addresses', async () => {
    await expect(validateWebhookURL('http://internal.example/', async () => ['10.1.2.3'])).rejects.toThrow('private/internal IP 10.1.2.3');
  });

  it.each([
    ['file:///etc/passwd', 'webhook URL scheme "file" not allowed; only http and https are permitted'],
    ['gopher://evil.com', 'webhook URL scheme "gopher" not allowed; only http and https are permitted'],
    ['ftp://files.example.com/data', 'webhook URL scheme "ftp" not allowed; only http and https are permitted'],
  ])('rejects the non-HTTP URL %s', async (u, message) => {
    await expect(validateWebhookURL(u)).rejects.toThrow(message);
  });

  it('reports lookup failures', async () => {
    await expect(
      validateWebhookURL('http://nowhere.invalid/', async () => {
        throw new Error('no such host');
      }),
    ).rejects.toThrow('webhook URL host lookup failed: no such host');
  });
});
