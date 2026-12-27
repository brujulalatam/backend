import { parseUsdc } from '@/marketplace/common/usdc';
import type { EscrowAction, EscrowStep } from '@/modules/escrows/escrows.interfaces';

interface Step {
  /** Who the contract asks for a signature. */
  signer: 'client' | 'arbiter' | 'anyone';
  args: (step: EscrowStep) => Record<string, unknown>;
}

const NOTHING = () => ({});
const CLIENT_AMOUNT = ({ client_amount_usdc = '0' }: EscrowStep) => ({ client_amount: Number(client_amount_usdc) ? parseUsdc(client_amount_usdc) : 0n });

export const STEPS: Record<EscrowAction, Step> = {
  approve: { signer: 'client', args: NOTHING },
  settle_team: { signer: 'client', args: NOTHING },
  reject: { signer: 'client', args: ({ reason_hash = '' }) => ({ reason: Buffer.from(reason_hash, 'hex') }) },
  settle_mutual: { signer: 'client', args: CLIENT_AMOUNT },
  arbitrate: { signer: 'arbiter', args: CLIENT_AMOUNT },
  refund_expired: { signer: 'anyone', args: NOTHING },
  release_after_review: { signer: 'anyone', args: NOTHING },
  split_after_arbitration_timeout: { signer: 'anyone', args: NOTHING },
  claim: { signer: 'anyone', args: ({ recipient }) => ({ recipient }) },
  extend_ttl: { signer: 'anyone', args: NOTHING },
};
