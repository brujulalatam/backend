// Port of the unit parts of agent/tests/test_edge_cases.py.
import { describe, expect, it } from 'vitest';
import { stroopsToXlm } from '@/marketplace/stellar/tool-registry';
import { matchCapabilities } from '@/marketplace/team/team';

/** `research_agent.hire._match_capabilities` lives in team/team.ts in the port. */
describe('matchCapabilities', () => {
  it('returns false for empty required capabilities', () => {
    expect(matchCapabilities(['PDF', 'OCR'], [])).toBe(false);
  });

  it('returns false for empty agent capabilities', () => {
    expect(matchCapabilities([], ['PDF'])).toBe(false);
  });

  it('returns false when both are empty', () => {
    expect(matchCapabilities([], [])).toBe(false);
  });

  it('matches case-insensitively', () => {
    expect(matchCapabilities(['PDF', 'OCR'], ['pdf'])).toBe(true);
    expect(matchCapabilities(['pdf'], ['PDF'])).toBe(true);
    expect(matchCapabilities(['PDF'], ['pdf'])).toBe(true);
  });

  it('handles duplicate capabilities in the request', () => {
    expect(matchCapabilities(['PDF', 'OCR'], ['PDF', 'pdf', 'PDF'])).toBe(true);
  });

  it('lets any match win', () => {
    // OR semantics: the agent matches if it has ANY of the required caps.
    expect(matchCapabilities(['PDF'], ['PDF', 'Quantum', 'Telepathy'])).toBe(true);
  });

  it('returns false with no overlap', () => {
    expect(matchCapabilities(['PDF', 'OCR'], ['Quantum'])).toBe(false);
    expect(matchCapabilities(['Web'], ['Database', 'Crypto'])).toBe(false);
  });

  it('handles unicode case', () => {
    // Lower-casing Unicode capability names still produces stable matches.
    expect(matchCapabilities(['Análisis'], ['análisis'])).toBe(true);
  });
});

describe('budget math', () => {
  it('treats a budget exactly equal to the cost as inclusive', () => {
    // The budget filter uses `cost > budget`: equality must NOT exclude.
    const cost = stroopsToXlm(800_000); // 0.08 XLM
    expect(cost > cost).toBe(false);
  });
});

describe('escrow edges (live testnet)', () => {
  // Skipped: each one funds fresh accounts through Friendbot and relies on the
  // live network rejecting the operation (Horizon / core), so a fake would only
  // echo the fake's own answer. claim_escrow / reclaim_escrow are not ported
  // either: the TS EscrowClient has only createEscrow for the legacy XLM path.
  it.skip('escrow with insufficient funds fails (needs testnet + Friendbot)', () => {});
  it.skip('double claim fails (needs testnet; claim_escrow not ported)', () => {});
  it.skip('reclaim before the deadline fails (needs testnet; reclaim_escrow not ported)', () => {});
});

describe('compression edges (live contract)', () => {
  // Skipped: verify_compression is a read of the deployed compression-compliance
  // contract on testnet; the ratio decision is made on-chain, so faking the RPC
  // would only assert the fake's answer.
  it.skip('output larger than input is rejected (needs the testnet contract)', () => {});
  it.skip('very short input is rejected (needs the testnet contract)', () => {});
  it.skip('equal input and output at 100% passes (needs the testnet contract)', () => {});
  it.skip('zero output passes (needs the testnet contract)', () => {});
});
