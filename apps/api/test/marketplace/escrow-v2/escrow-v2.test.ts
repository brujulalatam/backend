import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  Account,
  Contract,
  Keypair,
  nativeToScVal,
  Networks,
  Operation,
  type rpc,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { applyEscrowEvent, decodeEvent } from '@/marketplace/escrow-v2/event-indexer';
import { formatUsdc, parseUsdc } from '@/marketplace/routes/escrow-v2.controller';
import type { EscrowState, StoredEvent } from '@/marketplace/store/escrow-v2-store';
import { ContractsV2, ESCROW_SPEC, REGISTRY_SPEC } from '@/marketplace/stellar/v2/contracts-v2';
import { createMarketplaceApp, type Harness, postJson } from '@test/marketplace/support/app';

/**
 * The v2 escrow as the API sees it: events of a real testnet run (contracts/scripts/e2e-testnet.mjs, captured in
 * fixtures/testnet-events.json) decoded with the contract specs and projected into escrow states, plus the
 * amount helpers and the relay's refusal of anything but a signed call to the v2 contracts.
 */
interface RawEvent {
  id: string;
  ledger: number;
  ledgerClosedAt: string;
  contractId: string;
  txHash: string;
  topic: string[];
  value: string;
}

const fixture = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'testnet-events.json'), 'utf8')) as {
  escrow: string;
  registry: string;
  run: string;
  events: RawEvent[];
};

function asRpcEvent(raw: RawEvent): rpc.Api.EventResponse {
  return {
    id: raw.id,
    type: 'contract',
    ledger: raw.ledger,
    ledgerClosedAt: raw.ledgerClosedAt,
    contractId: new Contract(raw.contractId),
    txHash: raw.txHash,
    topic: raw.topic.map((t) => xdr.ScVal.fromXDR(t, 'base64')),
    value: xdr.ScVal.fromXDR(raw.value, 'base64'),
    inSuccessfulContractCall: true,
  } as unknown as rpc.Api.EventResponse;
}

function decodedEvents(): StoredEvent[] {
  return fixture.events.map((raw) => {
    const decoded = decodeEvent(asRpcEvent(raw), fixture.escrow);
    if (!decoded) throw new Error(`undecodable event ${raw.id}`);
    const { closedAtIso, ...rest } = decoded;
    return { ...rest, closed_at: Math.floor(Date.parse(closedAtIso) / 1000) };
  });
}

function project(events: StoredEvent[]): Map<string, EscrowState> {
  const states = new Map<string, EscrowState>();
  for (const event of events) {
    if (event.contract_id !== fixture.escrow || !event.task_id) continue;
    const next = applyEscrowEvent(states.get(event.task_id) ?? null, event);
    if (next) states.set(event.task_id, next);
  }
  return states;
}

const task = (name: string) => `e2e-${fixture.run}-${name}`;

describe('escrow events from testnet', () => {
  it('decodes every event both contracts emitted with the published specs', () => {
    const names = new Set(decodedEvents().map((e) => e.name));
    for (const name of [
      'AgentRegistered',
      'EscrowFunded',
      'EvidenceSubmitted',
      'ReputationRecorded',
      'EscrowReleased',
      'EscrowRejected',
      'EscrowResolved',
      'EscrowRefunded',
    ]) {
      expect(names).toContain(name);
    }
  });

  it('projects each outcome of the run into its final state', () => {
    const states = project(decodedEvents());
    expect(states.get(task('approval'))?.status).toBe('Released');
    expect(states.get(task('approval'))?.outcome.kind).toBe('Approved');

    const rejected = states.get(task('rejection'));
    expect(rejected?.status).toBe('Resolved');
    expect(rejected?.disputed_at).toBeGreaterThan(0);
    expect(rejected?.outcome).toMatchObject({ client_amount: '10000000', agent_amount: '20000000' });

    const team = states.get(task('team'));
    expect(team?.status).toBe('Released');
    expect(team?.shares).toHaveLength(3);
    expect(Object.keys(team?.evidence ?? {})).toHaveLength(3);

    expect(states.get(task('mutual'))?.status).toBe('Resolved');
    expect(states.get(task('expired'))?.status).toBe('Refunded');
    expect(states.get(task('review'))?.outcome.kind).toBe('ReviewElapsed');
    // The refused-arbiter transaction failed on chain, so it left no escrow behind.
    expect(states.has(task('refused'))).toBe(false);
    // The forged submit failed; the genuine one followed and was approved.
    expect(states.get(task('wrongkey'))?.status).toBe('Released');
  });

  it('ignores a second funding and events older than the state', () => {
    const events = decodedEvents().filter((e) => e.task_id === task('approval') && e.contract_id === fixture.escrow);
    const funded = events.find((e) => e.name === 'EscrowFunded')!;
    const state = applyEscrowEvent(null, funded)!;
    expect(applyEscrowEvent(state, funded)).toBeNull();
    const later = { ...state, last_ledger: state.last_ledger + 10 };
    const submitted = events.find((e) => e.name === 'EvidenceSubmitted')!;
    expect(applyEscrowEvent(later, submitted)).toBeNull();
  });

  it('tracks a deferred payment until it is claimed', () => {
    const funded = decodedEvents().find((e) => e.name === 'EscrowFunded' && e.task_id === task('approval'))!;
    const state = applyEscrowEvent(null, funded)!;
    const base = { ...funded, ledger: funded.ledger + 1, body: { task_id: funded.task_id, recipient: 'GOWED', amount: '5' } };
    const owed = applyEscrowEvent(state, { ...base, name: 'PaymentDeferred' })!;
    expect(owed.owed.GOWED).toBe('5');
    const twice = applyEscrowEvent(owed, { ...base, name: 'PaymentDeferred' })!;
    expect(twice.owed.GOWED).toBe('10');
    expect(applyEscrowEvent(twice, { ...base, name: 'PaymentClaimed' })!.owed.GOWED).toBeUndefined();
  });
});

describe('contract interfaces', () => {
  it('expose no administration of any kind', () => {
    const forbidden = /upgrade|update_wasm|admin|pause|set_owner|set_token|set_registry|set_escrow|^init|migrate|withdraw|sweep|set_fee/;
    for (const spec of [ESCROW_SPEC, REGISTRY_SPEC]) {
      const names = spec.funcs().map((f) => String(f.name));
      expect(names.length).toBeGreaterThan(5);
      expect(names.filter((n) => forbidden.test(n))).toEqual([]);
    }
  });
});

describe('USDC amounts', () => {
  it('parses and formats 7-decimal amounts exactly', () => {
    expect(parseUsdc('2')).toBe(20_000_000n);
    expect(parseUsdc('0.0000001')).toBe(1n);
    expect(parseUsdc('12.5')).toBe(125_000_000n);
    expect(formatUsdc(125_000_000n)).toBe('12.5');
    expect(formatUsdc('1')).toBe('0.0000001');
    expect(() => parseUsdc('0.00000001')).toThrow();
    expect(() => parseUsdc('-1')).toThrow();
    expect(() => parseUsdc('1e3')).toThrow();
  });
});

describe('POST /api/v2/tx', () => {
  let h: Harness;
  afterEach(async () => h?.close());

  function signedCall(contractId: string, signer = Keypair.random()): string {
    const tx = new TransactionBuilder(new Account(signer.publicKey(), '7'), { fee: '1000', networkPassphrase: Networks.TESTNET })
      .addOperation(Operation.invokeContractFunction({ contract: contractId, function: 'approve', args: [nativeToScVal('t')] }))
      .setTimeout(60)
      .build();
    tx.sign(signer);
    return tx.toXDR();
  }

  it('relays only signed calls to the v2 contracts', async () => {
    h = await createMarketplaceApp();
    const foreign = await h.request('/api/v2/tx', postJson({ signed_xdr: signedCall('CDUQPQI6SCMDBWK4ZKBMJGMGSJHHO5ARKDW45M7GJSEFNC44RUPD2WJQ') }));
    expect(foreign.status).toBe(400);
    expect(JSON.stringify(await foreign.json())).toMatch(/v2 escrow and registry/);
    const garbage = await h.request('/api/v2/tx', postJson({ signed_xdr: 'AAAA' }));
    expect(garbage.status).toBe(400);
    expect(h.chain.rpcStub.sendTransaction).not.toHaveBeenCalled();
  });

  it('parses a signed escrow call', async () => {
    h = await createMarketplaceApp();
    const contracts = h.app.get(ContractsV2);
    const escrow = h.settings.escrowV2.escrowContractId!;
    const parsed = contracts.parseSignedCall(signedCall(escrow));
    expect(parsed.kind).toBe('escrow');
    expect(parsed.fn).toBe('approve');
  });

  it('publishes the deployment the dashboard reads from', async () => {
    h = await createMarketplaceApp();
    const resp = await h.request('/api/v2/config');
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as Record<string, unknown>;
    expect(body.network).toBe('testnet');
    expect(body.escrow_contract).toBe(h.settings.escrowV2.escrowContractId);
    expect(body.registry_contract).toBe(h.settings.escrowV2.registryContractId);
    expect(body.wasm_hashes).toMatchObject({ escrow: expect.stringMatching(/^[0-9a-f]{64}$/) });
  });

  it('never hands browsers the configured RPC URL', async () => {
    const keyed = 'https://user:secret@rpc.provider.example/v1/secret-key?apikey=secret';
    h = await createMarketplaceApp({ env: { STELLAR_RPC_URL: keyed } });
    const body = (await (await h.request('/api/v2/config')).json()) as Record<string, unknown>;
    expect(body.rpc_url).toBe('https://soroban-testnet.stellar.org');
    expect(JSON.stringify(body)).not.toContain('secret');
    await h.close();

    h = await createMarketplaceApp({ env: { STELLAR_RPC_URL: keyed, PUBLIC_STELLAR_RPC_URL: 'https://rpc.example' } });
    expect(((await (await h.request('/api/v2/config')).json()) as Record<string, unknown>).rpc_url).toBe('https://rpc.example');
  });
});
