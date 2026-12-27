import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApi, type Harness, newWallet } from '@test/support/app';

describe('profiles', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createApi();
  });
  afterAll(() => h.close());

  it('keeps the profile of the wallet signed in', async () => {
    const wallet = newWallet();
    expect((await h.call('GET /profiles/me', { wallet })).data).toEqual({
      wallet,
      display_name: '',
      email: '',
      role: 'client',
      registered: false,
      created_at: null,
    });
    const saved = await h.call('PUT /profiles/me', { wallet, body: { display_name: 'Ana', email: 'ana@example.com' } });
    expect(saved).toMatchObject({ status: 200, data: { display_name: 'Ana', email: 'ana@example.com', registered: true } });
    expect((await h.call('GET /profiles/me', { wallet })).data).toEqual(saved.data);
    expect((await h.call('GET /profiles/me', { wallet: newWallet() })).data.registered).toBe(false);

    expect((await h.call('DELETE /profiles/me', { wallet })).status).toBe(200);
    expect((await h.call('GET /profiles/me', { wallet })).data.registered).toBe(false);
  });

  it('needs a session and a valid email', async () => {
    expect((await h.call('GET /profiles/me')).code).toBe('wallet_session_required');
    const { status, data } = await h.call('PUT /profiles/me', { wallet: newWallet(), body: { display_name: 'Ana', email: 'ana' } });
    expect(status).toBe(400);
    expect(data.errors).toMatchObject([{ field: 'email' }]);
  });

  it('says why there is no list', async () => {
    expect(await h.call('GET /profiles')).toMatchObject({ status: 405, code: 'action_unavailable', data: { action: 'list' } });
  });
});
