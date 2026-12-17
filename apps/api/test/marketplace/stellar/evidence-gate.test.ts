// Port of agent/tests/test_evidence_gate.py.
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { pyRepr, ValueError } from '@/marketplace/common/py';
import {
  type Attestation,
  buildEvidencePackage,
  type Check,
  EvidenceClient,
  evidenceContract,
  evidenceHash,
  evidenceHashHex,
  EvidenceNotConfigured,
  verifyDelivery,
} from '@/marketplace/stellar/evidence';
import { fakeChain, restoreAfterEach } from '@test/marketplace/stellar/helpers';

/**
 * The gate that decides whether money moves.
 *
 * 1. The hash binds a verdict to one specific deliverable, reproducibly.
 * 2. The verdict is made of named, objective checks, and the compression
 *    ratio is one of them rather than all of them.
 * 3. Every way the gate can fail to get an answer reads as "no".
 *
 * The chain is doubled here (getAttestation is replaced per test).
 */
const BRIEF = 'Analyse the Stellar agent tooling landscape and name the gaps.';
const GOOD =
  'Three structural gaps stand out. First, no settlement gate: escrow ' +
  'contracts release on a signature rather than on a check of the work. ' +
  'Second, no shared identity primitive for agents. Third, no evidence ' +
  'trail a client can audit without trusting the platform.';
const LONG_BRIEF = Array(9)
  .fill(
    'Produce a detailed competitive analysis of Stellar agent tooling, ' +
      'covering settlement, identity and evidence.',
  )
  .join(' ');

function pkg(
  options: {
    brief?: string;
    output?: string;
    taskId?: string;
    agentHandle?: string;
    calledTools?: unknown[];
    extra?: Record<string, unknown>;
  } = {},
) {
  return buildEvidencePackage(
    options.taskId ?? 't1',
    options.agentHandle ?? 'competitive-intel',
    options.brief ?? BRIEF,
    options.output ?? GOOD,
    options.calledTools,
    options.extra,
  );
}

function check(checks: Check[], name: string): Check {
  const found = checks.find((c) => c.name === name);
  if (!found) throw new Error(`no check named '${name}'; got ${JSON.stringify(checks.map((c) => c.name))}`);
  return found;
}

function words(word: string, count: number): string {
  return Array(count).fill(word).join(' ');
}

restoreAfterEach();

// ---------------------------------------------------------------------------
// 1. The hash
// ---------------------------------------------------------------------------

describe('the evidence hash is evidence', () => {
  it('hashes the same deliverable the same', () => {
    expect(evidenceHash(pkg()).equals(evidenceHash(pkg()))).toBe(true);
  });

  it('is reproducible from the package alone', () => {
    // A third party holding the brief and the output must arrive at the same
    // hash. That is what makes the verifier page possible.
    const mine = evidenceHashHex(pkg());
    const theirs = evidenceHashHex(buildEvidencePackage('t1', 'competitive-intel', BRIEF, GOOD));
    expect(mine).toBe(theirs);
  });

  it('changes when the output changes', () => {
    const edited = pkg({ output: GOOD + ' (edited after payment)' });
    expect(evidenceHashHex(edited)).not.toBe(evidenceHashHex(pkg()));
  });

  it('changes when the brief changes', () => {
    expect(evidenceHashHex(pkg({ brief: BRIEF + '?' }))).not.toBe(evidenceHashHex(pkg()));
  });

  it('does not change with the tool order', () => {
    // The set of tools is the evidence; the order they ran in is not.
    const a = pkg({ calledTools: ['web_search', 'summarise'] });
    const b = pkg({ calledTools: ['summarise', 'web_search'] });
    expect(evidenceHashHex(a)).toBe(evidenceHashHex(b));
  });

  it('normalises tool records of different shapes', () => {
    const a = pkg({ calledTools: [{ name: 'web_search' }] });
    const b = pkg({ calledTools: ['web_search'] });
    const c = pkg({ calledTools: [{ tool: 'web_search' }] });
    expect(evidenceHashHex(a)).toBe(evidenceHashHex(b));
    expect(evidenceHashHex(b)).toBe(evidenceHashHex(c));
  });

  it('carries no timestamp or run id in the package', () => {
    // Anything that varies between runs would make the hash unverifiable by
    // somebody holding only the deliverable.
    const flat = pyRepr(pkg()).toLowerCase();
    for (const word of ['time', 'date', 'created', 'uuid', 'run_id', 'nonce']) {
      expect(flat.includes(word), `'${word}' would make the hash unreproducible`).toBe(false);
    }
  });

  it('keeps extra fields from shadowing the real ones', () => {
    const p = pkg({ extra: { output: 'something else', task_id: 'other' } });
    expect(p.output).toBe(GOOD);
    expect(p.task_id).toBe('t1');
    expect(p.extra?.output).toBe('something else');
  });

  it('is thirty-two bytes', () => {
    expect(evidenceHash(pkg())).toHaveLength(32);
  });
});

// ---------------------------------------------------------------------------
// 2. The verdict
// ---------------------------------------------------------------------------

describe('the verdict', () => {
  it('passes a real deliverable', () => {
    const [passed, checks] = verifyDelivery(pkg());
    expect(passed, JSON.stringify(checks.filter((c) => !c.passed))).toBe(true);
    expect(checks, 'a check disappeared without the list changing').toHaveLength(4);
  });

  it('fails an empty output', () => {
    const [passed, checks] = verifyDelivery(pkg({ output: '' }));
    expect(passed).toBe(false);
    expect(check(checks, 'delivered_something').passed).toBe(false);
  });

  it('does not take an error message for a deliverable', () => {
    const [passed, checks] = verifyDelivery(
      pkg({
        output:
          'Error: the upstream model timed out after three retries ' + 'and produced nothing at all for this brief.',
      }),
    );
    expect(passed).toBe(false);
    expect(check(checks, 'not_an_error_message').passed).toBe(false);
  });

  it.each([
    'Error: ...',
    'Exception in thread',
    'Traceback (most recent call last)',
    'Failed to reach the provider',
    'Unable to complete the brief',
    'I cannot help with that',
    "I'm sorry, I can't do this",
  ])('catches the usual failure opening %j', (opening) => {
    const text = opening + ' ' + words('filler', 40);
    const [, checks] = verifyDelivery(pkg({ output: text }));
    expect(check(checks, 'not_an_error_message').passed).toBe(false);
  });

  it('still passes a report that discusses errors', () => {
    // Only the first line is checked, and only as a prefix.
    const text =
      'The landscape has three gaps worth naming in detail here. ' +
      'Error handling across these tools is inconsistent, and ' +
      'failures are reported late. ' +
      words('more', 30);
    const [passed, checks] = verifyDelivery(pkg({ output: text }));
    expect(check(checks, 'not_an_error_message').passed).toBe(true);
    expect(passed).toBe(true);
  });

  it('fails a one-word answer', () => {
    const [passed, checks] = verifyDelivery(pkg({ output: 'Done.' }));
    expect(passed).toBe(false);
    expect(check(checks, 'long_enough_to_be_a_deliverable').passed).toBe(false);
  });
});

describe('the ratio is secondary', () => {
  it('fails padding against a substantial brief', () => {
    const [passed, checks] = verifyDelivery(pkg({ brief: LONG_BRIEF, output: words('padding', 600) }));
    expect(passed).toBe(false);
    expect(check(checks, 'within_compression_limit').passed).toBe(false);
  });

  it('does not punish a short brief answered well', () => {
    // A ten-word brief answered in fifty words is 500%, and completely normal.
    const [passed, checks] = verifyDelivery(pkg());
    const ratio = check(checks, 'within_compression_limit');
    expect(passed).toBe(true);
    expect(ratio.passed).toBe(true);
    expect(ratio.detail).toContain('not measured');
  });

  it('skipping the ratio is not skipping the verdict', () => {
    // The other three checks still run on a short brief.
    const [passed, checks] = verifyDelivery(pkg({ brief: 'short brief', output: '' }));
    expect(passed).toBe(false);
    expect(check(checks, 'within_compression_limit').passed).toBe(true);
    expect(check(checks, 'delivered_something').passed).toBe(false);
  });

  it('the ratio alone cannot pass a delivery', () => {
    const [passed] = verifyDelivery(pkg({ brief: LONG_BRIEF, output: 'Error: no.' }));
    expect(passed).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 3. The gate fails closed
// ---------------------------------------------------------------------------

describe('the gate fails closed', () => {
  function gate() {
    const { chain, settings } = fakeChain();
    return new EvidenceClient(chain, settings);
  }

  /** `monkeypatch.setattr(ev, "get_attestation", ...)`. */
  function attestation(client: EvidenceClient, record: Partial<Attestation> | null) {
    return vi.spyOn(client, 'getAttestation').mockResolvedValue(record as Attestation | null);
  }

  it('denies when no contract is configured', async () => {
    vi.stubEnv('EVIDENCE_CONTRACT', undefined);
    const [allowed, why] = await gate().settlementAllowed('t1', pkg());
    expect(allowed).toBe(false);
    expect(why).toContain('no attestation layer configured');
  });

  it('denies when there is no attestation on chain', async () => {
    const client = gate();
    attestation(client, null);
    const [allowed, why] = await client.settlementAllowed('t1', pkg());
    expect(allowed).toBe(false);
    expect(why).toContain('no attestation on chain');
  });

  it('denies a failing verdict', async () => {
    const client = gate();
    attestation(client, { passed: false, evidence_hash: evidenceHashHex(pkg()) });
    const [allowed, why] = await client.settlementAllowed('t1', pkg());
    expect(allowed).toBe(false);
    expect(why).toContain('failing verdict');
  });

  it('denies an attestation for different evidence', async () => {
    // Pass a small deliverable, get the attestation, then hand over something
    // else and point at the same on-chain record.
    const client = gate();
    attestation(client, {
      passed: true,
      evidence_hash: createHash('sha256').update('what was actually checked').digest('hex'),
    });
    const [allowed, why] = await client.settlementAllowed('t1', pkg());
    expect(allowed).toBe(false);
    expect(why).toContain('different evidence');
  });

  it('denies when the chain is unreachable', async () => {
    const client = gate();
    const boom = Object.assign(new Error('soroban-testnet.stellar.org unreachable'), { name: 'ConnectionError' });
    vi.spyOn(client, 'getAttestation').mockRejectedValue(boom);
    const [allowed, why] = await client.settlementAllowed('t1', pkg());
    expect(allowed).toBe(false);
    expect(why).toContain('could not read the attestation');
  });

  it('denies a malformed record', async () => {
    const client = gate();
    attestation(client, { passed: true });
    const [allowed] = await client.settlementAllowed('t1', pkg());
    expect(allowed).toBe(false);
  });

  it('opens only on a pass for this exact evidence', async () => {
    const client = gate();
    const p = pkg();
    attestation(client, { passed: true, evidence_hash: evidenceHashHex(p), attested_at: 1792560122 });
    const [allowed, why] = await client.settlementAllowed('t1', p);
    expect(allowed).toBe(true);
    expect(why).toContain('hash matches');
  });

  it('closes again for an edited deliverable', async () => {
    // Same on-chain attestation, deliverable changed afterwards.
    const client = gate();
    const original = pkg();
    attestation(client, { passed: true, evidence_hash: evidenceHashHex(original), attested_at: 1792560122 });
    expect((await client.settlementAllowed('t1', original))[0]).toBe(true);

    const edited = pkg({ output: GOOD + ' (edited after payment)' });
    const [allowed, why] = await client.settlementAllowed('t1', edited);
    expect(allowed).toBe(false);
    expect(why).toContain('different evidence');
  });
});

describe('configuration', () => {
  it('raises for an absent contract rather than returning a falsy value', () => {
    // A falsy return would get mixed up with "no attestation".
    vi.stubEnv('EVIDENCE_CONTRACT', undefined);
    expect(() => evidenceContract()).toThrow(EvidenceNotConfigured);
  });

  it('is read at call time', () => {
    // So a process that loads .env after importing still sees it.
    vi.stubEnv('EVIDENCE_CONTRACT', 'CDW2GATRG5M3AZQ');
    expect(evidenceContract()).toBe('CDW2GATRG5M3AZQ');
  });

  it('lets an explicit argument win', () => {
    vi.stubEnv('EVIDENCE_CONTRACT', 'CFROMENV');
    expect(evidenceContract('CEXPLICIT')).toBe('CEXPLICIT');
  });

  it('attest refuses a hash that is not 32 bytes', async () => {
    const { chain, settings } = fakeChain();
    const call = new EvidenceClient(chain, settings).attest(null, 't1', 'GABC', Buffer.from('too short'), true);
    await expect(call).rejects.toThrow(ValueError);
    await expect(call).rejects.toThrow(/32 bytes/);
  });
});
