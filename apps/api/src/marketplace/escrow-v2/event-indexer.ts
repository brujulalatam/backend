import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { rpc, scValToNative } from '@stellar/stellar-sdk';
import { errorMessage } from '@/marketplace/common/py';
import { MARKETPLACE_SETTINGS, type MarketplaceSettings } from '@/marketplace/config/settings';
import { StellarChain } from '@/marketplace/stellar/chain';
import { ContractsV2, ESCROW_SPEC, REGISTRY_SPEC, toJson } from '@/marketplace/stellar/v2/contracts-v2';
import { type EscrowState, type EscrowStatus, EscrowV2Store, type StoredEvent } from '@/marketplace/store/escrow-v2-store';

/**
 * Reads the v2 escrow and registry events from Soroban RPC (`getEvents`), stores them decoded, and folds the
 * escrow events into `escrow_v2_state`. This is how the API knows an escrow's state: from what the contract
 * published, never from a request.
 *
 * RPC keeps events for a limited window (about 7 days on testnet), so the indexer starts at the deployment
 * ledger (`ESCROW_V2_START_LEDGER`) when that is still inside the window, and otherwise at the oldest ledger
 * the node has; an escrow funded before that is read directly from the contract when asked for.
 */
const CURSOR = 'escrow-v2';
const PAGE = 200;

/** Apply one decoded escrow event to the projection. Returns the new state, or null to leave it unchanged. */
export function applyEscrowEvent(state: EscrowState | null, event: StoredEvent): EscrowState | null {
  const body = event.body;
  if (event.name === 'EscrowFunded') {
    if (state) return null;
    const shares = (body.shares as { handle: string; amount: string }[]) ?? [];
    return {
      task_id: event.task_id,
      client: String(body.client),
      arbiter: String(body.arbiter),
      amount: String(body.amount),
      deadline: Number(body.deadline),
      review_window: Number(body.review_window),
      status: 'Funded',
      funded_at: event.closed_at,
      submitted_at: 0,
      disputed_at: 0,
      closed_at: 0,
      shares: shares.map((share) => ({ handle: String(share.handle), amount: String(share.amount) })),
      evidence: {},
      owed: {},
      outcome: {},
      funded_tx: event.tx_hash,
      last_ledger: event.ledger,
    };
  }
  if (!state || event.ledger < state.last_ledger) return null;
  const next: EscrowState = { ...state, evidence: { ...state.evidence }, owed: { ...state.owed }, last_ledger: event.ledger };
  const close = (status: EscrowStatus) => {
    next.status = status;
    next.closed_at = event.closed_at;
    next.outcome = { event: event.name, tx_hash: event.tx_hash, ...body };
  };
  switch (event.name) {
    case 'EvidenceSubmitted':
      next.evidence[String(body.handle)] = String(body.evidence_hash);
      if (body.complete === true) {
        next.status = 'Submitted';
        next.submitted_at = event.closed_at;
      }
      return next;
    case 'EscrowRejected':
      next.status = 'Disputed';
      next.disputed_at = event.closed_at;
      return next;
    case 'EscrowReleased':
      close('Released');
      return next;
    case 'EscrowRefunded':
      close('Refunded');
      return next;
    case 'EscrowResolved':
      close('Resolved');
      return next;
    case 'PaymentDeferred': {
      const recipient = String(body.recipient);
      next.owed[recipient] = (BigInt(next.owed[recipient] ?? '0') + BigInt(String(body.amount))).toString();
      return next;
    }
    case 'PaymentClaimed':
      delete next.owed[String(body.recipient)];
      return next;
    default:
      return null;
  }
}

/** Decode an RPC event of one of the v2 contracts. Null for events the specs do not declare. */
export function decodeEvent(
  raw: rpc.Api.EventResponse,
  escrowId: string,
): Omit<StoredEvent, 'closed_at'> & { closedAtIso: string } | null {
  const contractId = raw.contractId ? raw.contractId.toString() : '';
  const spec = contractId === escrowId ? ESCROW_SPEC : REGISTRY_SPEC;
  let parsed: { name: string; data: Record<string, unknown> } | undefined;
  try {
    parsed = spec.parseEvent(raw.topic, raw.value);
  } catch {
    parsed = undefined;
  }
  if (!parsed) return null;
  const body = toJson(parsed.data) as Record<string, unknown>;
  // `name` is the struct name as the spec declares it (`EscrowFunded`); fall back to the first topic.
  const name = parsed.name || String(scValToNative(raw.topic[0]!));
  return {
    event_id: raw.id,
    contract_id: contractId,
    ledger: raw.ledger,
    closedAtIso: raw.ledgerClosedAt,
    tx_hash: raw.txHash,
    name,
    task_id: typeof body.task_id === 'string' ? body.task_id : '',
    handle: typeof body.handle === 'string' ? body.handle : '',
    body,
  };
}

@Injectable()
export class EscrowEventIndexer implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger('escrow-v2-indexer');
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly chain: StellarChain,
    private readonly contracts: ContractsV2,
    private readonly store: EscrowV2Store,
    @Inject(MARKETPLACE_SETTINGS) private readonly settings: MarketplaceSettings,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.contracts.configured()) {
      this.logger.warn('ESCROW_V2_CONTRACT_ID / REGISTRY_V2_CONTRACT_ID not set: the v2 event indexer is off');
      return;
    }
    this.timer = setInterval(() => void this.runCycle(), this.settings.escrowV2.indexerIntervalSeconds * 1000);
    this.timer.unref?.();
    void this.runCycle();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Read every page available now. Overlapping cycles are skipped; errors are logged and retried next cycle. */
  async runCycle(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    let stored = 0;
    try {
      for (let page = 0; page < 50; page++) {
        const count = await this.readPage();
        stored += count.stored;
        if (count.read < PAGE) break;
      }
    } catch (error) {
      this.logger.warn(`getEvents failed: ${errorMessage(error)}`);
    } finally {
      this.running = false;
    }
    return stored;
  }

  private async readPage(): Promise<{ read: number; stored: number }> {
    const escrowId = this.contracts.contractId('escrow');
    const registryId = this.contracts.contractId('registry');
    const filters: rpc.Api.EventFilter[] = [{ type: 'contract', contractIds: [escrowId, registryId] }];
    const server = this.chain.rpc();
    const saved = await this.store.getCursor(CURSOR);
    let response: rpc.Api.GetEventsResponse;
    if (saved) {
      response = await server.getEvents({ cursor: saved.cursor, filters, limit: PAGE });
    } else {
      const health = await server.getHealth();
      const oldest = 'oldestLedger' in health ? Number(health.oldestLedger) : 0;
      const startLedger = Math.max(this.settings.escrowV2.startLedger, oldest + 1);
      response = await server.getEvents({ startLedger, filters, limit: PAGE });
    }
    let stored = 0;
    for (const raw of response.events) {
      const decoded = decodeEvent(raw, escrowId);
      if (!decoded) continue;
      const { closedAtIso, ...rest } = decoded;
      const event: StoredEvent = { ...rest, closed_at: Math.floor(Date.parse(closedAtIso) / 1000) };
      if (await this.store.insertEvent(event)) {
        stored++;
        if (event.contract_id === escrowId && event.task_id) await this.project(event);
      }
    }
    if (response.cursor) await this.store.setCursor(CURSOR, response.cursor, response.latestLedger);
    return { read: response.events.length, stored };
  }

  private async project(event: StoredEvent): Promise<void> {
    const current = await this.store.getState(event.task_id);
    const next = applyEscrowEvent(current, event);
    if (next) await this.store.saveState(next);
  }
}
