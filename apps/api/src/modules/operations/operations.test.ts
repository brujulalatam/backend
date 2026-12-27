import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Operation } from '@/modules/operations/operations.interfaces';
import { OperationsRecorder } from '@/modules/operations/operations.recorder';
import { OperationsStore } from '@/modules/operations/operations.store';
import { createApi, type Harness, newWallet } from '@test/support/app';

const OPERATION: Operation = {
  id: '1042',
  request_id: 'request-1',
  operation: 'payments.create',
  method: 'POST',
  caller: null,
  target: null,
  status: 201,
  code: 'created',
  duration_ms: 12,
  at: '2026-12-27T14:05:00.000Z',
};

describe('operations', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await createApi();
  });
  afterEach(() => h.close());

  it('shows the record to an administrator, and to nobody else', async () => {
    const store = h.app.get(OperationsStore);
    const list = vi.spyOn(store, 'list').mockResolvedValue({ items: [OPERATION], total: 1 });
    vi.spyOn(store, 'summary').mockResolvedValue([]);
    vi.spyOn(store, 'get').mockImplementation(async (id) => (id === OPERATION.id ? OPERATION : null));
    const token = h.access.signInAdmin(1);

    expect((await h.call('GET /operations?failed=true&caller=GABC&limit=5', { token })).data).toEqual({ items: [OPERATION], total: 1, limit: 5, offset: 0 });
    expect(list).toHaveBeenCalledWith({ limit: 5, offset: 0, failed: true, caller: 'GABC' });
    expect((await h.call('GET /operations/summary', { token })).data).toEqual({ items: [] });
    expect((await h.call('GET /operations/1042', { token })).data).toEqual(OPERATION);
    expect((await h.call('GET /operations/7', { token })).code).toBe('not_found');
    expect((await h.call('GET /operations/abc', { token })).code).toBe('invalid_input');

    expect((await h.call('GET /operations')).status).toBe(401);
    expect((await h.call('GET /operations', { token: h.access.signIn(2, 'approved') })).status).toBe(403);
    expect((await h.call('GET /operations', { wallet: newWallet() })).status).toBe(401);
  });

  it('writes down who did what, never what was sent', async () => {
    const wallet = newWallet();
    await h.call('PUT /profiles/me', { wallet, body: { display_name: 'Ana', email: 'ana@example.com' } });
    await h.call('GET /payments/pay-0123456789abcdef0123', { wallet });
    expect(h.operations).toMatchObject([
      { operation: 'profiles.save', method: 'PUT', caller: { kind: 'wallet', id: wallet }, status: 200 },
      { target: 'pay-0123456789abcdef0123', status: 404, code: 'payment_not_found' },
    ]);
    expect(JSON.stringify(h.operations)).not.toContain('ana@example.com');
  });
});

describe('the recorder', () => {
  const entry = (requestId: string) => ({ requestId, operation: 'x', method: 'GET', caller: null, target: null, status: 200, code: 'ok', durationMs: 1, at: new Date() });

  it('keeps what the database did not take for the next time', async () => {
    const insert = vi.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValue(undefined);
    const recorder = new OperationsRecorder({ insert } as unknown as OperationsStore);
    recorder.record(entry('a'));
    await recorder.flush();
    recorder.record(entry('b'));
    await recorder.flush();
    expect(insert.mock.lastCall![0].map(({ requestId }: { requestId: string }) => requestId)).toEqual(['a', 'b']);
    await recorder.flush();
    expect(insert).toHaveBeenCalledTimes(2);
  });

  it('writes what is left when the API stops', async () => {
    const insert = vi.fn().mockResolvedValue(undefined);
    const recorder = new OperationsRecorder({ insert } as unknown as OperationsStore);
    recorder.record(entry('a'));
    await recorder.onApplicationShutdown();
    expect(insert).toHaveBeenCalledTimes(1);
  });
});
