import type { DisputeKind, PaymentStatus, PaymentStep, WorkStatus } from '@/marketplace/trustless-work/payments.store';

/** What a browser needs to check a transaction before its wallet signs it. */
export interface PaymentsConfig {
  enabled: boolean;
  provider: string;
  network: string;
  network_passphrase: string;
  rpc_url: string | null;
  usdc_issuer: string;
  usdc_contract: string;
  platform: string | null;
  resolver: string | null;
  wasm_hashes: string[];
  fee_bps: number;
  delivery_seconds: number;
  review_seconds: number;
  release_after_review: boolean;
  /** The agents this server can deliver for. */
  agents: string[];
}

/** How a closed payment ended for the client. */
export type PaymentOutcome = 'paid' | 'refunded' | 'split';

export interface PaymentSummary {
  id: string;
  agent: string;
  client: string;
  task: string;
  amount_usdc: string;
  status: PaymentStatus;
  work: WorkStatus;
  outcome: PaymentOutcome | null;
  contract_id: string | null;
  contract_url: string | null;
  created_at: number;
  funded_at: number | null;
  deadline: number | null;
  delivered_at: number | null;
  review_ends_at: number | null;
  closed_at: number | null;
  dispute: { kind: DisputeKind; reason: string; note: string; opened_at: number } | null;
  client_amount_usdc: string | null;
  roles: { service_provider: string; receiver: string; resolver: string; platform: string };
}

export interface PaymentTransaction {
  step: PaymentStep;
  hash: string;
  at: number;
  url: string;
}

export interface PaymentDetail extends PaymentSummary {
  output: string | null;
  evidence_hash: string | null;
  transactions: PaymentTransaction[];
  /** Stellar could not be read just now: this is the last thing we knew. */
  stale: boolean;
}
