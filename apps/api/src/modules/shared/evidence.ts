import { doc } from '@brujula/http';
import { StreamableFile } from '@nestjs/common';
import { z } from 'zod';
import { EVIDENCE_FORMAT, type EvidenceCheck, verifyEvidence } from '@/marketplace/evidence/evidence-format';
import { CheckSchema, transactionHash } from '@/modules/shared/fields';

/** The evidence of a delivery, checked against the hash the agent wrote on Stellar. */
export interface Evidence {
  document: Record<string, unknown>;
  on_chain_hash: string | null;
  valid: boolean;
  checks: EvidenceCheck[];
}

export const EvidenceDocumentSchema = z
  .record(z.string(), z.unknown())
  .meta({
    description: 'The evidence document: what was delivered, the tests it went through and the verdict. Its format is public: see `docs/EVIDENCE_FORMAT.md`.',
    example: { format: EVIDENCE_FORMAT, network: 'testnet', task_id: 'v2-3f9c1b2a7d454e0f9a3f9c1b', verdict: 'passed' },
  });

export const EvidenceSchema = z
  .object({
    document: EvidenceDocumentSchema,
    on_chain_hash: transactionHash('The hash of the document that the agent wrote on Stellar, or null when there is none.').nullable(),
    valid: doc(z.boolean(), 'Whether every check passed.'),
    checks: doc(z.array(CheckSchema), 'The checks, one by one.'),
  })
  .meta({ id: 'Evidence' }) satisfies z.ZodType<Evidence>;

export const evidenceOf = (document: Record<string, unknown>, onChainHash: string | null, zip?: Buffer | null): Evidence => ({
  document,
  on_chain_hash: onChainHash,
  ...verifyEvidence(document, onChainHash, zip),
});

export const ZIP = {
  contentType: 'application/zip',
  description: 'The ZIP file.',
  example: 'The bytes of the ZIP',
};

export const zipFile = (content: Buffer, name: string): StreamableFile =>
  new StreamableFile(content, { type: ZIP.contentType, disposition: `attachment; filename="${name}.zip"`, length: content.length });
