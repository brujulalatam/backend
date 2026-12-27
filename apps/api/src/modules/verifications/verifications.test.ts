import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { EvidenceClient } from '@/marketplace/stellar/evidence';
import { WALLET_EXAMPLE } from '@/modules/shared/fields';
import { createApi, type Harness } from '@test/support/app';

const CONTRACT = 'CDW2GATRG5M3AZQFLL6ZZLIIIDAB7Y5QRA3UASESJCJVQF7JPXIFLNVK';
const words = (count: number) => Array.from({ length: count }, (_, index) => `word${index}`).join(' ');

describe('verifications', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createApi({ env: { EVIDENCE_CONTRACT: CONTRACT } });
  });
  afterEach(() => void vi.restoreAllMocks());
  afterAll(() => h.close());

  const attested = (record: Partial<{ evidence_hash: string; passed: boolean }> | null) =>
    vi
      .spyOn(h.app.get(EvidenceClient), 'getAttestation')
      .mockResolvedValue(record && { task_id: 't9', agent: WALLET_EXAMPLE, evidence_hash: 'ab'.repeat(32), passed: true, attested_at: 7, ...record });
  const body = { task_id: 't9', brief: 'Write a summary', output: words(30), agent: 'writer', called_tools: ['a2a'] };

  it('reads the verdict of a task from Stellar', async () => {
    attested(null);
    expect((await h.call('GET /verifications/t1')).data).toMatchObject({ task_id: 't1', attested: false, verdict: null, contract: CONTRACT });
    attested({});
    expect((await h.call('GET /verifications/t1')).data).toMatchObject({ attested: true, verdict: 'passed', attested_at: 7 });
    vi.spyOn(h.app.get(EvidenceClient), 'getAttestation').mockRejectedValue(new TypeError('boom'));
    expect(await h.call('GET /verifications/t1')).toMatchObject({ status: 502, code: 'attestation_unreadable' });
  });

  it('compares a deliverable with the hash on Stellar', async () => {
    attested(null);
    const unattested = await h.call('POST /verifications', { body });
    expect(unattested.data).toMatchObject({ attested: false, matches: false, verdict: null, recomputed_verdict: 'passed', conclusion: 'not_attested' });
    const { computed_hash } = unattested.data;
    expect(computed_hash).toMatch(/^[0-9a-f]{64}$/);

    attested({ evidence_hash: computed_hash.toUpperCase(), passed: false });
    expect((await h.call('POST /verifications', { body })).data).toMatchObject({
      matches: true,
      verdict: 'failed',
      evidence_hash: computed_hash,
      conclusion: 'verified_failed',
    });
    expect((await h.call('POST /verifications', { body: { ...body, output: words(31) } })).data).toMatchObject({ matches: false, conclusion: 'other_deliverable' });
    attested({ evidence_hash: computed_hash });
    expect((await h.call('POST /verifications', { body })).data.conclusion).toBe('verified_passed');
  });

  it('refuses a field of another type', async () => {
    const { status, data } = await h.call('POST /verifications', { body: { ...body, called_tools: 'a2a' } });
    expect(status).toBe(400);
    expect(data.errors).toMatchObject([{ field: 'called_tools' }]);
  });

  it('says so when the contract is not set up', async () => {
    vi.stubEnv('EVIDENCE_CONTRACT', undefined);
    expect(await h.call('GET /verifications/t1')).toMatchObject({ status: 503, code: 'not_configured' });
    vi.stubEnv('EVIDENCE_CONTRACT', CONTRACT);
  });
});
