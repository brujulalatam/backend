import { Controller, Get, HttpCode, Inject, Param, Post, Req, UseFilters } from '@nestjs/common';
import type { Request } from 'express';
import { errorMessage, errorWithType } from '@/marketplace/common/py';
import { MARKETPLACE_SETTINGS, type MarketplaceSettings } from '@/marketplace/config/settings';
import { DetailExceptionFilter } from '@/marketplace/http/detail-exception.filter';
import { HttpError } from '@/marketplace/http/errors';
import { validateBody } from '@/marketplace/http/validation';
import {
  type Attestation,
  buildEvidencePackage,
  EvidenceClient,
  EvidenceNotConfigured,
  evidenceHashHex,
  verifyDelivery,
} from '@/marketplace/stellar/evidence';

/**
 * The public verifier: no session, wallet or key. Anybody holding a task id,
 * or a deliverable they were given, can check what the chain says about it.
 */
const VerifySchema = {
  task_id: { type: 'str' },
  brief: { type: 'str' },
  output: { type: 'str' },
  agent_handle: { type: 'str', default: '' },
  called_tools: { type: 'list', default: [] },
} as const;

@Controller('api')
@UseFilters(DetailExceptionFilter)
export class VerifyController {
  constructor(
    private readonly evidence: EvidenceClient,
    @Inject(MARKETPLACE_SETTINGS) private readonly settings: MarketplaceSettings,
  ) {}

  private contract(): string | null {
    return process.env.EVIDENCE_CONTRACT || null;
  }

  private explorer(contract: string | null): string | null {
    if (!contract) return null;
    const net = (this.settings.stellar.passphrase || '').includes('Public') ? 'public' : 'testnet';
    return `https://stellar.expert/explorer/${net}/contract/${contract}`;
  }

  /** What Stellar records about a task's evidence, read from the contract. */
  @Get('verify/:task_id')
  async attestation(@Param('task_id') taskId: string): Promise<Record<string, unknown>> {
    const contract = this.contract();
    let record: Attestation | null;
    try {
      record = await this.evidence.getAttestation(taskId);
    } catch (error) {
      if (error instanceof EvidenceNotConfigured) {
        throw new HttpError(503, `no attestation layer is configured on this deployment: ${error.message}`);
      }
      throw new HttpError(502, `could not read the attestation (${errorWithType(error)})`);
    }
    if (record === null) {
      return {
        task_id: taskId,
        attested: false,
        contract,
        explorer: this.explorer(contract),
        note: 'no attestation on chain for this task. That is not a verdict — it means nothing has been checked yet.',
      };
    }
    return {
      task_id: taskId,
      attested: true,
      verdict: record.passed ? 'passed' : 'failed',
      evidence_hash: record.evidence_hash ?? null,
      agent: record.agent ?? null,
      attested_at: record.attested_at ?? null,
      contract,
      explorer: this.explorer(contract),
    };
  }

  /** Recompute a deliverable's evidence hash and compare it with the chain. Nothing is stored or written. */
  // FastAPI answered 200 for every POST; Nest defaults to 201.
  @Post('verify')
  @HttpCode(200)
  async deliverable(@Req() req: Request): Promise<Record<string, unknown>> {
    const body = validateBody(VerifySchema, req.body);
    const pkg = buildEvidencePackage(body.task_id, body.agent_handle, body.brief, body.output, body.called_tools);
    const computed = evidenceHashHex(pkg);
    const [recomputedPassed, checks] = verifyDelivery(pkg);
    const recomputed = recomputedPassed ? 'passed' : 'failed';
    const contract = this.contract();

    let record: Attestation | null;
    try {
      record = await this.evidence.getAttestation(body.task_id);
    } catch (error) {
      if (error instanceof EvidenceNotConfigured) throw new HttpError(503, errorMessage(error));
      throw new HttpError(502, `could not read the attestation (${errorWithType(error)})`);
    }
    if (record === null) {
      return {
        task_id: body.task_id,
        computed_hash: computed,
        attested: false,
        matches: false,
        verdict: null,
        recomputed_verdict: recomputed,
        checks,
        contract,
        explorer: this.explorer(contract),
        conclusion: 'There is no attestation for this task, so nothing confirms this deliverable was ever checked.',
      };
    }

    const onChain = (record.evidence_hash || '').toLowerCase();
    const matches = onChain === computed;
    const passed = Boolean(record.passed);
    let conclusion: string;
    if (matches && passed) {
      conclusion = 'This is the deliverable that was checked, and the check passed. The payout was justified.';
    } else if (matches) {
      conclusion = 'This is the deliverable that was checked, and the check failed. The client should have been refunded.';
    } else {
      conclusion =
        'This is NOT the deliverable that was checked. The attestation on chain is for different content, ' +
        'so it says nothing about what you are holding.';
    }
    return {
      task_id: body.task_id,
      computed_hash: computed,
      attested_hash: onChain,
      attested: true,
      matches,
      verdict: passed ? 'passed' : 'failed',
      recomputed_verdict: recomputed,
      checks,
      agent: record.agent ?? null,
      attested_at: record.attested_at ?? null,
      contract,
      explorer: this.explorer(contract),
      conclusion,
    };
  }
}
