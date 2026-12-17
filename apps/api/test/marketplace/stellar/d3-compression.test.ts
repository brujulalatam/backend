// Port of agent/tests/test_d3_compression.py: every case needs a live network, so all are skipped.
import { describe, it } from 'vitest';

/**
 * verify_compression (ToolRegistry.verifyCompression in the port) is a read of
 * the deployed compression-compliance contract on testnet: the ratio decision
 * is made on-chain, so faking the RPC would only assert the fake's own answer.
 * The escrow-gating cases additionally fund accounts through Friendbot and
 * rely on claim_escrow / reclaim_escrow, which are not ported.
 */
describe('compression compliance (live contract)', () => {
  it.skip('compliant output: 20% <= 50% (needs the testnet contract)', () => {});
  it.skip('bloated output rejected: 90% > 50% (needs the testnet contract)', () => {});
  it.skip('exact boundary passes: 50% <= 50% (needs the testnet contract)', () => {});
  it.skip('zero input rejected (needs the testnet contract)', () => {});
  it.skip('small ratio strict: 15% > 10% (needs the testnet contract)', () => {});
  it.skip('large ratio lenient: 95% <= 100% (needs the testnet contract)', () => {});
});

describe('compliance gates escrow (live testnet)', () => {
  it.skip('bloated output blocks escrow release (needs testnet; reclaim/claim_escrow not ported)', () => {});
  it.skip('compliant output allows the agent claim (needs testnet; claim_escrow not ported)', () => {});
});
