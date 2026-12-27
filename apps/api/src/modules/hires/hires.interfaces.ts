import type { Check } from '@/marketplace/stellar/evidence';
import type { Refund, Settlement } from '@/marketplace/x402/settlements';
import type { UnsignedTransaction } from '@/modules/shared/contract-call';

export type HireStatus = 'pending' | 'running' | 'complete' | 'failed' | 'refunded';
export type SettlementStatus = 'pending' | 'settled' | 'refunded' | 'expired';

/** A job given to an agent, as its client sees it. */
export interface Hire {
  task_id: string;
  agent: string;
  task: string;
  status: string;
  /** What the agent wrote, once it finished. */
  output: string | null;
  escrow_tx: string | null;
  deadline_unix: number;
  settlement_status: SettlementStatus;
}

/** Where the agent is paid, and who says so. */
export interface AgentIdentity {
  agent: string;
  agent_id_8004: number | null;
  payment_address: string;
  address_source: '8004' | 'local';
  registry: string;
}

/** The deposit to sign, and the id the job will have. */
export interface PreparedDeposit extends UnsignedTransaction {
  task_id: string;
  amount_usdc: string;
  deadline_unix: number;
  agent_identity: AgentIdentity | null;
}

export interface DepositRequest {
  wallet: string;
  amount_usdc: string;
  agent?: string;
  deadline_seconds: number;
}

export interface SignedDeposit {
  signed_xdr: string;
  agent?: string;
  task?: string;
  link_to?: string;
}

/** What anybody can see of a job that locked money. */
export interface PublicHire {
  task_id: string;
  agent: string;
  status: string;
  settlement_status: SettlementStatus;
  deadline_unix: number;
  created_at: number;
  escrow_tx: string;
  escrow_tx_url: string;
  refund_tx: string | null;
}

/** The escrow of a job as the network has it. */
export interface HireEscrow {
  task_id: string;
  on_chain: boolean;
  escrow_status: string | null;
  client: string | null;
  agent: string | null;
  amount_usdc: string | null;
  deadline_unix: number | null;
  settlement_status: SettlementStatus | null;
  contract_id: string | null;
  contract_url: string | null;
}

export interface Attesting {
  status: string;
  tx: string | null;
}

/** How a finished job was checked and paid. */
export interface HireSettlement extends Hire {
  evidence: {
    hash: string;
    verdict: 'passed' | 'failed';
    checks: Check[];
    attestation: Attesting | null;
    gate: { allowed: boolean; reason: string };
    contract: string | null;
  };
  settlement: Settlement | null;
  refund: Refund | null;
}
