import { Inject, Injectable } from '@nestjs/common';
import { ApiError } from '@brujula/http';
import { MARKETPLACE_SETTINGS, type MarketplaceSettings } from '@/marketplace/config/settings';
import { buildEvidencePackage, EvidenceClient, EvidenceNotConfigured, evidenceHashHex, verifyDelivery } from '@/marketplace/stellar/evidence';
import { explorer } from '@/modules/shared/explorer';
import type { Attested, Deliverable, Verification } from '@/modules/verifications/verifications.interfaces';

@Injectable()
export class VerificationsService {
  constructor(
    private readonly evidence: EvidenceClient,
    @Inject(MARKETPLACE_SETTINGS) private readonly settings: MarketplaceSettings,
  ) {}

  async get(taskId: string): Promise<Attested> {
    const record = await this.evidence.getAttestation(taskId).catch((cause: unknown) => {
      throw new ApiError(cause instanceof EvidenceNotConfigured ? 'not_configured' : 'attestation_unreadable', { cause });
    });
    const contract = process.env.EVIDENCE_CONTRACT || null;
    return {
      task_id: taskId,
      attested: record !== null,
      verdict: record && verdictOf(Boolean(record.passed)),
      evidence_hash: record?.evidence_hash?.toLowerCase() ?? null,
      agent: record?.agent ?? null,
      attested_at: record?.attested_at ?? null,
      contract,
      contract_url: contract && explorer(this.settings.stellar.network).contract(contract),
    };
  }

  async verify({ task_id, agent, brief, output, called_tools }: Deliverable): Promise<Verification> {
    const attested = await this.get(task_id);
    const pkg = buildEvidencePackage(task_id, agent, brief, output, called_tools);
    const computed = evidenceHashHex(pkg);
    const [passed, checks] = verifyDelivery(pkg);
    const matches = attested.evidence_hash === computed;
    return {
      ...attested,
      computed_hash: computed,
      matches,
      recomputed_verdict: verdictOf(passed),
      checks,
      conclusion: conclusionOf(attested, matches),
    };
  }
}

const verdictOf = (passed: boolean) => (passed ? 'passed' : 'failed');

function conclusionOf({ attested, verdict }: Attested, matches: boolean): Verification['conclusion'] {
  if (!attested) return 'not_attested';
  if (!matches) return 'other_deliverable';
  return verdict === 'passed' ? 'verified_passed' : 'verified_failed';
}
