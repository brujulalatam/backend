import { createHash } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import {
  buildDeliverableZip,
  buildEvidenceDocument,
  EVIDENCE_FORMAT,
  evidenceDocumentHash,
  readDeliverableZip,
  verifyEvidence,
} from '@/marketplace/evidence/evidence-format';

const files = [
  { path: 'output.md', content: Buffer.from('# Report\n\nThree sources, all cited.\n') },
  { path: 'brief.md', content: Buffer.from('Compare three Stellar wallets.') },
  { path: 'data/tools.json', content: Buffer.from('["search","fetch"]') },
];

function evidence(tests = [{ name: 'has_output', passed: true, detail: 'output.md present' }]) {
  const zip = buildDeliverableZip(files);
  const document = buildEvidenceDocument({
    network: 'testnet',
    escrowContract: 'CD5ZLEYLQPOOXR54HMGADBFY3PZ7PR3OVBVRBPWUVSX4KEBOTTAKDYEO',
    taskId: 'v2-0123456789abcdef01234567',
    handle: 'researcher',
    deliveryKey: Keypair.random().publicKey(),
    files,
    zip,
    tests,
    createdAt: new Date('2026-12-20T00:00:00Z'),
  });
  return { zip, document };
}

describe('deliverable ZIP', () => {
  it('is byte-for-byte reproducible whatever the input order', () => {
    const a = buildDeliverableZip(files);
    const b = buildDeliverableZip([...files].reverse());
    expect(a.equals(b)).toBe(true);
  });

  it('reads back the files it holds, sorted by path', () => {
    const read = readDeliverableZip(buildDeliverableZip(files));
    expect(read.map((f) => f.path)).toEqual(['brief.md', 'data/tools.json', 'output.md']);
    expect(read.find((f) => f.path === 'output.md')?.content.toString()).toContain('Three sources');
  });

  it('refuses paths that could escape the archive', () => {
    for (const path of ['../x', '/etc/passwd', 'a//b', 'a\\b', './a', '']) {
      expect(() => buildDeliverableZip([{ path, content: Buffer.from('x') }])).toThrow();
    }
  });
});

describe('evidence document', () => {
  it('describes the ZIP and its files', () => {
    const { zip, document } = evidence();
    expect(document.format).toBe(EVIDENCE_FORMAT);
    expect(document.deliverable.sha256).toBe(createHash('sha256').update(zip).digest('hex'));
    expect(document.deliverable.files).toHaveLength(3);
    expect(document.verdict).toBe('passed');
  });

  it('verifies against the hash on chain, the ZIP and its files', () => {
    const { zip, document } = evidence();
    const onChain = evidenceDocumentHash(document);
    const result = verifyEvidence(document as unknown as Record<string, unknown>, onChain, zip);
    expect(result.valid).toBe(true);
    expect(result.checks.map((c) => c.name)).toEqual([
      'format',
      'document_matches_chain',
      'verdict_follows_tests',
      'zip_matches_document',
      'files_match_document',
    ]);
  });

  it('fails when the document, the ZIP or the verdict was changed', () => {
    const { zip, document } = evidence();
    const onChain = evidenceDocumentHash(document);
    const edited = { ...document, verdict: 'failed' } as unknown as Record<string, unknown>;
    expect(verifyEvidence(edited, onChain, zip).valid).toBe(false);
    const otherZip = buildDeliverableZip([...files, { path: 'extra.txt', content: Buffer.from('x') }]);
    const withOtherZip = verifyEvidence(document as unknown as Record<string, unknown>, onChain, otherZip);
    expect(withOtherZip.checks.find((c) => c.name === 'zip_matches_document')?.passed).toBe(false);
    expect(verifyEvidence(document as unknown as Record<string, unknown>, null).valid).toBe(false);
  });

  it('calls a delivery with a failed test, or with no tests at all, failed', () => {
    expect(evidence([{ name: 'cites_sources', passed: false, detail: '0 sources' }]).document.verdict).toBe('failed');
    expect(evidence([]).document.verdict).toBe('failed');
  });
});
