import { readFileSync } from 'node:fs';
import { Contract, type rpc, xdr } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import { applyEscrowEvent, decodeEvent } from '@/marketplace/escrow-v2/event-indexer';
import type { EscrowState, StoredEvent } from '@/marketplace/store/escrow-v2-store';
import { ESCROW_SPEC, REGISTRY_SPEC } from '@/marketplace/stellar/v2/contracts-v2';

/** The events of a real run on testnet (`contracts/scripts/e2e-testnet.mjs`), decoded and turned into escrows. */
interface RawEvent {
  id: string;
  ledger: number;
  ledgerClosedAt: string;
  contractId: string;
  txHash: string;
  topic: string[];
  value: string;
}

const fixture = JSON.parse(readFileSync(new URL('../../../test/support/fixtures/testnet-events.json', import.meta.url), 'utf8')) as {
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
