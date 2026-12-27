import type { EscrowStatus, Job } from '@/marketplace/store/escrow-v2-store';
import type { ChainEvent, UnsignedTransaction } from '@/modules/shared/contract-call';

/** What a browser needs to check a transaction before its wallet signs it. */
export interface EscrowsConfig {
  network: string;
  network_passphrase: string;
  rpc_url: string | null;
  escrow_contract: string | null;
  escrow_contract_url: string | null;
  registry_contract: string | null;
  registry_contract_url: string | null;
  usdc_contract: string | null;
  wasm_hashes: { escrow: string; registry: string };
}

/** The part of one agent. */
export interface EscrowShare {
  agent: string;
  amount_usdc: string;
  evidence_hash: string | null;
}

export interface Escrow {
  task_id: string;
  client: string;
  arbiter: string;
  amount_usdc: string;
  status: EscrowStatus;
  deadline_unix: number;
  review_window_seconds: number;
  funded_at: number;
  submitted_at: number | null;
  disputed_at: number | null;
  closed_at: number | null;
  shares: EscrowShare[];
}

/** One of the list: read from the events of the contract. */
export interface ListedEscrow extends Escrow {
  funded_tx: string;
  funded_tx_url: string;
}

export interface EscrowDelivery {
  agent: string;
  evidence_hash: string;
  submit_tx: string | null;
  submit_tx_url: string | null;
}

/** Everything about one task: the money, the work and what happened. */
export interface EscrowDetail {
  task_id: string;
  /** Null until the wallet sends the transaction that creates it. */
  escrow: Escrow | null;
  read_from: 'contract' | 'events' | null;
  job: Pick<Job, 'status' | 'created_at'> | null;
  deliveries: EscrowDelivery[];
  events: ChainEvent[];
  contract_url: string;
}

export interface NewEscrow {
  task: string;
  shares: { agent: string; amount_usdc: string }[];
  arbiter: string;
  deadline_seconds: number;
  review_window_seconds: number;
}

/** The transaction that creates an escrow. */
export interface PreparedEscrow extends UnsignedTransaction {
  task_id: string;
  amount_usdc: string;
  deadline_unix: number;
  review_window_seconds: number;
}

export interface EscrowStep {
  action: EscrowAction;
  source: string;
  client_amount_usdc?: string;
  reason_hash?: string;
  recipient?: string;
}

export const ESCROW_ACTIONS = [
  'approve',
  'settle_team',
  'reject',
  'settle_mutual',
  'arbitrate',
  'refund_expired',
  'release_after_review',
  'split_after_arbitration_timeout',
  'claim',
  'extend_ttl',
] as const;
export type EscrowAction = (typeof ESCROW_ACTIONS)[number];

/** The escrow as the contract returns it. */
export interface EscrowRecord {
  client: string;
  arbiter: string;
  amount: bigint;
  payees: { handle: string; owner: string; payout: string; amount: bigint; evidence?: Buffer | null }[];
  deadline: bigint;
  review_window: bigint;
  funded_at: bigint;
  submitted_at: bigint;
  disputed_at: bigint;
  closed_at: bigint;
  status: unknown;
}
