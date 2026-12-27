import { Keypair } from '@stellar/stellar-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { createApi, type Harness, json } from '@test/support/app';

const HORIZON = 'https://horizon-testnet.stellar.org';

describe('status', () => {
  let h: Harness;
  afterEach(() => h.close());

  it('says how the server and its account are', async () => {
    const orchestrator = Keypair.random();
    h = await createApi({ env: { ORCHESTRATOR_SECRET_KEY: orchestrator.secret(), STELLAR_LOW_BALANCE_XLM: '10' } });
    h.chain.http.on('GET', HORIZON, () => json({}));
    h.chain.http.on('GET', `${HORIZON}/accounts/${orchestrator.publicKey()}`, () =>
      json({ balances: [{ asset_type: 'credit_alphanum4', balance: '5' }, { asset_type: 'native', balance: '7.5000000' }] }),
    );
    expect((await h.call('GET /status')).data).toEqual({
      network: 'testnet',
      horizon_url: HORIZON,
      horizon_reachable: true,
      payments: { trustless_work: false, escrow_v2: true, x402: true },
      orchestrator: { configured: true, public_key: orchestrator.publicKey(), xlm_balance: 7.5, min_balance_xlm: 10, low_balance: true },
    });
    const metrics = await h.send('GET /status/metrics');
    expect(metrics.headers.get('content-type')).toContain('text/plain; version=0.0.4');
    expect(await metrics.text()).toBe(
      [
        '# HELP stellar_orchestrator_xlm_balance Orchestrator account XLM balance.',
        '# TYPE stellar_orchestrator_xlm_balance gauge',
        'stellar_orchestrator_xlm_balance{network="testnet"} 7.5',
        '# HELP stellar_horizon_up Horizon reachability (1=up, 0=down).',
        '# TYPE stellar_horizon_up gauge',
        'stellar_horizon_up{network="testnet"} 1',
        '# HELP stellar_orchestrator_low_balance 1 when orchestrator XLM is below the threshold.',
        '# TYPE stellar_orchestrator_low_balance gauge',
        'stellar_orchestrator_low_balance{network="testnet"} 1',
        '',
      ].join('\n'),
    );
  });

  it('works without an account and with Horizon down', async () => {
    h = await createApi();
    expect((await h.call('GET /status')).data).toMatchObject({
      horizon_reachable: false,
      orchestrator: { configured: false, public_key: null, xlm_balance: null, low_balance: false },
    });
    const text = await (await h.send('GET /status/metrics')).text();
    expect(text).not.toContain('stellar_orchestrator_xlm_balance{');
    expect(text).toContain('stellar_horizon_up{network="testnet"} 0');
  });
});
