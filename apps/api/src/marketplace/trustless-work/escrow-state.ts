/**
 * What a Trustless Work V1 single-release contract stores (`get_escrow`), and what it means for a payment.
 * Field names are the contract's own.
 */
export interface EscrowRecord {
  engagement_id: string;
  title: string;
  description: string;
  amount: bigint;
  /** Basis points for the platform. Brújula charges 0. */
  platform_fee: number;
  roles: {
    approver: string;
    service_provider: string;
    platform: string;
    release_signer: string;
    dispute_resolver: string;
    receiver: string;
  };
  milestones: { description: string; status: string; evidence: string; approved: boolean }[];
  flags: { disputed: boolean; released: boolean; resolved: boolean };
  trustline: { address: string };
}

/** The terms a payment was agreed on. The contract must say the same before anybody signs or pays. */
export interface PaymentTerms {
  id: string;
  client: string;
  service_provider: string;
  receiver: string;
  resolver: string;
  platform: string;
  amount: bigint;
  token: string;
}

export type ChainStatus = 'deployed' | 'funded' | 'delivered' | 'approved' | 'released' | 'disputed' | 'resolved';

/** Milestone status the agent's delivery key writes together with the evidence hash. */
export const DELIVERED = 'delivered';

/** Trustless Work keeps 0.3 % of what leaves the contract, a refund included. */
export const TRUSTLESS_WORK_FEE_BPS = 30;

/** The first term the contract holds differently from the agreed ones, or null when they all match. */
export function termsMismatch(escrow: EscrowRecord, terms: PaymentTerms): string | null {
  const pairs: [string, unknown, unknown][] = [
    ['engagement_id', escrow.engagement_id, terms.id],
    ['amount', escrow.amount, terms.amount],
    ['platform_fee', escrow.platform_fee, 0],
    ['approver', escrow.roles?.approver, terms.client],
    ['release_signer', escrow.roles?.release_signer, terms.client],
    ['service_provider', escrow.roles?.service_provider, terms.service_provider],
    ['receiver', escrow.roles?.receiver, terms.receiver],
    ['dispute_resolver', escrow.roles?.dispute_resolver, terms.resolver],
    ['platform', escrow.roles?.platform, terms.platform],
    ['trustline', escrow.trustline?.address, terms.token],
    ['milestones', escrow.milestones?.length, 1],
  ];
  return pairs.find(([, actual, expected]) => actual !== expected)?.[0] ?? null;
}

/** The agent's delivery is on the contract: its status and the evidence hash, which are written together. */
export function isDelivered(escrow: EscrowRecord): boolean {
  const milestone = escrow.milestones[0];
  return milestone?.status === DELIVERED && Boolean(milestone.evidence);
}

/** Closed states first: a released contract holds no balance, and anyone in it can still raise the dispute flag. */
export function chainStatus(escrow: EscrowRecord, balance: bigint): ChainStatus {
  if (escrow.flags.released) return 'released';
  if (escrow.flags.resolved) return 'resolved';
  if (escrow.flags.disputed) return 'disputed';
  if (balance < escrow.amount) return 'deployed';
  if (escrow.milestones[0]?.approved) return 'approved';
  return isDelivered(escrow) ? 'delivered' : 'funded';
}
