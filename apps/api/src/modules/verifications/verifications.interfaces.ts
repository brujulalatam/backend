import type { Check } from '@/marketplace/stellar/evidence';

/** What Stellar says about the evidence of a task. */
export interface Attested {
  task_id: string;
  attested: boolean;
  /** Null when nothing was checked yet: that is not a verdict. */
  verdict: 'passed' | 'failed' | null;
  evidence_hash: string | null;
  agent: string | null;
  attested_at: number | null;
  contract: string | null;
  contract_url: string | null;
}

/** A deliverable against what Stellar says. */
export interface Verification extends Attested {
  computed_hash: string;
  /** The deliverable is the one that was checked. */
  matches: boolean;
  recomputed_verdict: 'passed' | 'failed';
  checks: Check[];
  conclusion: 'not_attested' | 'other_deliverable' | 'verified_passed' | 'verified_failed';
}

export interface Deliverable {
  task_id: string;
  brief: string;
  output: string;
  agent: string;
  called_tools: string[];
}
