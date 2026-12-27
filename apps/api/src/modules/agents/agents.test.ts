import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ContractCallError, ContractsV2 } from '@/marketplace/stellar/v2/contracts-v2';
import { EscrowV2Store } from '@/marketplace/store/escrow-v2-store';
import { createApi, type Harness, newWallet } from '@test/support/app';

const owner = newWallet();
const RECORD = {
  handle: 'research-agent',
  owner,
  payout: owner,
  delivery_key: newWallet(),
  max_price: 15_000_000n,
  arbiters: [],
  url: 'https://agents.example.com/research-agent',
  capabilities: ['research'],
  model_tier: 'standard',
  max_tokens: 4096,
  active: true,
  registered_at: 1_790_000_000n,
  updated_at: 1_790_000_100n,
};
const PROFILE = { payout: owner, delivery_key: newWallet(), max_price_usdc: '2.5', url: 'https://agents.example.com/research-agent' };

describe('agents', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createApi();
  });
  afterEach(() => void vi.restoreAllMocks());
  afterAll(() => h.close());

  /** The registry with one agent. */
  const registry = () =>
    vi.spyOn(h.app.get(ContractsV2), 'read').mockImplementation(async (_, fn, args) => {
      const known = !args?.handle || args.handle === RECORD.handle;
      if (fn === 'agent' && !known) throw new ContractCallError('agent failed', 'UnknownAgent');
      const answers: Record<string, unknown> = {
        count: 1,
        list: [RECORD],
        agent: RECORD,
        terms: known ? { owner } : null,
        reputation: { completed: 12, refunded: 1, disputed: 0, extra: 'not shown' },
      };
      return answers[fn] as never;
    });
  const prepares = () => vi.spyOn(h.app.get(ContractsV2), 'build').mockImplementation(async (kind, fn, _, source) => ({
    xdr: 'AAAA',
    contract_id: h.settings.escrowV2.registryContractId!,
    function: fn,
    source,
    network_passphrase: h.settings.stellar.passphrase,
    other_signers: [],
    kind,
  }));

  it('lists what the registry has, in USDC', async () => {
    const read = registry();
    const { data } = await h.call('GET /agents?limit=10&offset=20');
    expect(data).toMatchObject({ total: 1, limit: 10, offset: 20, items: [{ handle: 'research-agent', max_price_usdc: '1.5', reputation: { completed: 12, refunded: 1, disputed: 0 } }] });
    expect(read).toHaveBeenCalledWith('registry', 'list', { start: 20, limit: 10 });
  });

  it('reads one with what happened to it', async () => {
    registry();
    vi.spyOn(h.app.get(EscrowV2Store), 'eventsForHandle').mockResolvedValue([
      { event_id: '1-1', contract_id: h.settings.escrowV2.registryContractId!, ledger: 7, closed_at: 1_790_000_000, tx_hash: 'a'.repeat(64), name: 'AgentRegistered', task_id: '', handle: 'research-agent', body: {} },
    ]);
    expect((await h.call('GET /agents/research-agent')).data).toMatchObject({
      registered_at: 1_790_000_000,
      events: [{ name: 'AgentRegistered', tx_url: `https://stellar.expert/explorer/testnet/tx/${'a'.repeat(64)}` }],
    });
    expect(await h.call('GET /agents/nobody')).toMatchObject({ status: 404, code: 'agent_not_found' });
  });

  it('prepares the transactions its owner signs', async () => {
    registry();
    const build = prepares();
    const registered = await h.call('POST /agents', { body: { handle: 'new-agent', owner, profile: PROFILE } });
    expect(registered.data).toMatchObject({ function: 'register', source: owner, other_signers: [] });
    expect(build.mock.lastCall![2]).toMatchObject({ handle: 'new-agent', profile: { max_price: 25_000_000n, arbiters: [], capabilities: [] } });
    expect((await h.call('PUT /agents/research-agent', { body: { profile: PROFILE } })).data).toMatchObject({ function: 'update', source: owner });
    expect((await h.call('PATCH /agents/research-agent', { body: { active: false } })).data).toMatchObject({ function: 'set_active', source: owner });
    expect((await h.call('PATCH /agents/nobody', { body: { active: false } })).code).toBe('agent_not_found');
  });

  it('says what the contract would refuse before anybody signs', async () => {
    registry();
    vi.spyOn(h.app.get(ContractsV2), 'build').mockRejectedValue(new ContractCallError('register would fail', 'HandleTaken'));
    const register = () => h.call('POST /agents', { body: { handle: 'research-agent', owner, profile: PROFILE } });
    expect(await register()).toMatchObject({ status: 409, code: 'contract_refused', data: { reason: 'HandleTaken' } });
    vi.spyOn(h.app.get(ContractsV2), 'build').mockRejectedValue(new ContractCallError('The account does not exist'));
    expect(await register()).toMatchObject({ status: 502, code: 'transaction_not_built' });
  });

  it('is off until the registry is set up', async () => {
    h.settings.escrowV2.registryContractId = null;
    expect(await h.call('GET /agents')).toMatchObject({ status: 503, code: 'not_configured' });
  });
});
