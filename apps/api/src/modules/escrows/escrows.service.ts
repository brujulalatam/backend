import { randomBytes } from 'node:crypto';
import { Inject, Injectable, type StreamableFile } from '@nestjs/common';
import { ApiError, type Page, type PageWindow, pageOf } from '@brujula/http';
import { nowSeconds } from '@/marketplace/common/py';
import { formatUsdc, parseUsdc } from '@/marketplace/common/usdc';
import { MARKETPLACE_SETTINGS, type MarketplaceSettings } from '@/marketplace/config/settings';
import { ContractsV2, toJson } from '@/marketplace/stellar/v2/contracts-v2';
import { WASM_HASHES } from '@/marketplace/stellar/v2/specs.generated';
import { type EscrowState, type EscrowStatus, EscrowV2Store } from '@/marketplace/store/escrow-v2-store';
import type {
  Escrow,
  EscrowDetail,
  EscrowRecord,
  EscrowsConfig,
  EscrowStep,
  ListedEscrow,
  NewEscrow,
  PreparedEscrow,
} from '@/modules/escrows/escrows.interfaces';
import { STEPS } from '@/modules/escrows/escrow-steps';
import { chainEvent, prepareCall, type UnsignedTransaction } from '@/modules/shared/contract-call';
import { type Evidence, evidenceOf, zipFile } from '@/modules/shared/evidence';
import { explorer } from '@/modules/shared/explorer';

@Injectable()
export class EscrowsService {
  private readonly pages: ReturnType<typeof explorer>;

  constructor(
    private readonly contracts: ContractsV2,
    private readonly store: EscrowV2Store,
    @Inject(MARKETPLACE_SETTINGS) private readonly settings: MarketplaceSettings,
  ) {
    this.pages = explorer(settings.stellar.network);
  }

  config(): EscrowsConfig {
    const { stellar, escrowV2 } = this.settings;
    const escrow = escrowV2.escrowContractId || null;
    const registry = escrowV2.registryContractId || null;
    return {
      network: stellar.network,
      network_passphrase: stellar.passphrase,
      rpc_url: stellar.publicRpcUrl,
      escrow_contract: escrow,
      escrow_contract_url: escrow && this.pages.contract(escrow),
      registry_contract: registry,
      registry_contract_url: registry && this.pages.contract(registry),
      usdc_contract: escrowV2.tokenContractId,
      wasm_hashes: WASM_HASHES,
    };
  }

  async list(query: PageWindow & { client?: string; status?: EscrowStatus }): Promise<Page<ListedEscrow>> {
    const { items, total } = await this.store.listStates(query);
    const view = (state: EscrowState) => ({ ...fromEvents(state), funded_tx: state.funded_tx, funded_tx_url: this.pages.tx(state.funded_tx) });
    return pageOf(items.map(view), total, query);
  }

  async get(taskId: string): Promise<EscrowDetail> {
    const [record, state, events, job, deliveries] = await Promise.all([
      this.onChain(taskId),
      this.store.getState(taskId),
      this.store.eventsForTask(taskId),
      this.store.getJob(taskId),
      this.store.deliveriesForTask(taskId),
    ]);
    if (!record && !state && !job) throw new ApiError('escrow_not_found');
    return {
      task_id: taskId,
      escrow: record ? fromContract(taskId, record) : state && fromEvents(state),
      read_from: record ? 'contract' : state && 'events',
      job: job && { status: job.status, created_at: job.created_at },
      deliveries: deliveries.map(({ handle, evidence_hash, submit_tx }) => ({
        agent: handle,
        evidence_hash,
        submit_tx: submit_tx || null,
        submit_tx_url: submit_tx ? this.pages.tx(submit_tx) : null,
      })),
      events: events.map((event) => chainEvent(event, this.pages)),
      contract_url: this.pages.contract(this.contracts.contractId('escrow')),
    };
  }

  async create(client: string, { task, shares, arbiter, deadline_seconds, review_window_seconds }: NewEscrow): Promise<PreparedEscrow> {
    const taskId = `v2-${randomBytes(12).toString('hex')}`;
    const deadline = Math.trunc(nowSeconds()) + deadline_seconds;
    const parts = shares.map(({ agent, amount_usdc }) => ({ handle: agent, amount: parseUsdc(amount_usdc) }));
    const args = { client, task_id: taskId, shares: parts, deadline: BigInt(deadline), review_window: BigInt(review_window_seconds), arbiter };
    const call = await prepareCall(this.contracts, 'escrow', 'create_escrow', args, client);
    await this.store.saveJob({ task_id: taskId, client, task_text: task, handles: parts.map((part) => part.handle) });
    return {
      ...call,
      task_id: taskId,
      amount_usdc: formatUsdc(parts.reduce((sum, part) => sum + part.amount, 0n)),
      deadline_unix: deadline,
      review_window_seconds,
    };
  }

  async prepareStep(taskId: string, step: EscrowStep): Promise<UnsignedTransaction> {
    const escrow = await this.onChain(taskId);
    if (!escrow) throw new ApiError('escrow_not_found');
    const { signer, args } = STEPS[step.action];
    if (signer !== 'anyone' && step.source !== escrow[signer]) throw new ApiError('escrow_wrong_signer', { data: { signer } });
    return prepareCall(this.contracts, 'escrow', step.action, { task_id: taskId, ...args(step) }, step.source);
  }

  async evidence(taskId: string, agent: string): Promise<Evidence> {
    const delivery = await this.store.getDelivery(taskId, agent);
    if (!delivery) throw new ApiError('delivery_not_found');
    return evidenceOf(JSON.parse(delivery.evidence_json), await this.evidenceHash(taskId, agent), delivery.deliverable);
  }

  async verify(taskId: string, agent: string, document: Record<string, unknown>, zip?: string): Promise<Evidence> {
    return evidenceOf(document, await this.evidenceHash(taskId, agent), zip ? Buffer.from(zip, 'base64') : null);
  }

  async package(wallet: string, taskId: string, agent: string): Promise<StreamableFile> {
    const job = await this.store.getJob(taskId);
    if (job?.client !== wallet) throw new ApiError('escrow_not_found');
    const delivery = await this.store.getDelivery(taskId, agent);
    if (!delivery) throw new ApiError('delivery_not_found');
    return zipFile(delivery.deliverable, `${taskId}-${agent}`);
  }

  onChain(taskId: string): Promise<EscrowRecord | null> {
    return this.contracts.readOrNull<EscrowRecord>('escrow', 'escrow', { task_id: taskId }, 'NotFound');
  }

  private async evidenceHash(taskId: string, agent: string): Promise<string | null> {
    const escrow = await this.onChain(taskId);
    const share = escrow && fromContract(taskId, escrow).shares.find((one) => one.agent === agent);
    return share ? share.evidence_hash : null;
  }
}

/** The contract and the events write 0 for what has not happened. */
const when = (seconds: bigint | number) => Number(seconds) || null;

export function fromContract(taskId: string, record: EscrowRecord): Escrow {
  return {
    task_id: taskId,
    client: record.client,
    arbiter: record.arbiter,
    amount_usdc: formatUsdc(record.amount),
    status: toJson(record.status) as EscrowStatus,
    deadline_unix: Number(record.deadline),
    review_window_seconds: Number(record.review_window),
    funded_at: Number(record.funded_at),
    submitted_at: when(record.submitted_at),
    disputed_at: when(record.disputed_at),
    closed_at: when(record.closed_at),
    shares: record.payees.map(({ handle, amount, evidence }) => ({
      agent: String(handle),
      amount_usdc: formatUsdc(amount),
      evidence_hash: evidence ? String(toJson(evidence)) : null,
    })),
  };
}

function fromEvents(state: EscrowState): Escrow {
  return {
    task_id: state.task_id,
    client: state.client,
    arbiter: state.arbiter,
    amount_usdc: formatUsdc(state.amount),
    status: state.status,
    deadline_unix: state.deadline,
    review_window_seconds: state.review_window,
    funded_at: state.funded_at,
    submitted_at: when(state.submitted_at),
    disputed_at: when(state.disputed_at),
    closed_at: when(state.closed_at),
    shares: state.shares.map(({ handle, amount }) => ({ agent: handle, amount_usdc: formatUsdc(amount), evidence_hash: state.evidence[handle] ?? null })),
  };
}
