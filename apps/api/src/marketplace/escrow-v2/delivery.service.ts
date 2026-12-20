import { Inject, Injectable, Logger } from '@nestjs/common';
import { Keypair } from '@stellar/stellar-sdk';
import { pySplit, RuntimeError } from '@/marketplace/common/py';
import { MARKETPLACE_SETTINGS, type MarketplaceSettings } from '@/marketplace/config/settings';
import {
  buildDeliverableZip,
  buildEvidenceDocument,
  canonicalEvidence,
  type DeliverableFile,
  type EvidenceDocument,
  evidenceDocumentHash,
} from '@/marketplace/evidence/evidence-format';
import { buildEvidencePackage, verifyDelivery } from '@/marketplace/stellar/evidence';
import { ContractsV2, type SentCall } from '@/marketplace/stellar/v2/contracts-v2';
import { EscrowV2Store } from '@/marketplace/store/escrow-v2-store';

/**
 * Deliveries of Brújula's demo agents: build the deliverable ZIP and the evidence document, then submit the
 * document's hash to the escrow, signed with the agent's delivery key.
 *
 * Delivery keys come from `AGENT_DELIVERY_SECRETS` (a JSON object, handle → secret seed). The registry refuses a
 * delivery key equal to the agent's owner or payout account, and the escrow accepts it for `submit` only, so a
 * leaked delivery key can claim a delivery but never move money. A key is used only while it is the one the
 * registry lists for that handle.
 */
export interface DeliveryResult {
  handle: string;
  evidence_hash: string;
  verdict: 'passed' | 'failed';
  submit: SentCall;
  evidence: EvidenceDocument;
}

export class DeliveryKeyMissing extends RuntimeError {
  override name = 'DeliveryKeyMissing';
}

export function deliveryKeys(env: Record<string, string | undefined> = process.env): Map<string, Keypair> {
  const raw = (env.AGENT_DELIVERY_SECRETS ?? '').trim();
  const keys = new Map<string, Keypair>();
  if (!raw) return keys;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new RuntimeError('AGENT_DELIVERY_SECRETS is not valid JSON (expected {"handle": "S..."})');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new RuntimeError('AGENT_DELIVERY_SECRETS must be a JSON object of handle → secret');
  }
  for (const [handle, secret] of Object.entries(parsed as Record<string, unknown>)) {
    keys.set(handle, Keypair.fromSecret(String(secret)));
  }
  return keys;
}

/** The files a demo agent delivers for a text task. */
export function textDeliverable(brief: string, output: string, calledTools: string[]): DeliverableFile[] {
  return [
    { path: 'brief.md', content: Buffer.from(brief, 'utf8') },
    { path: 'output.md', content: Buffer.from(output, 'utf8') },
    { path: 'tools.json', content: Buffer.from(`${JSON.stringify([...calledTools].sort(), null, 2)}\n`, 'utf8') },
  ];
}

@Injectable()
export class DeliveryService {
  private readonly logger = new Logger('escrow-v2-delivery');

  constructor(
    private readonly contracts: ContractsV2,
    private readonly store: EscrowV2Store,
    @Inject(MARKETPLACE_SETTINGS) private readonly settings: MarketplaceSettings,
  ) {}

  /** The delivery key for `handle`, checked against the registry. Throws `DeliveryKeyMissing`. */
  async keyFor(handle: string): Promise<Keypair> {
    const key = deliveryKeys().get(handle);
    if (!key) throw new DeliveryKeyMissing(`No delivery key configured for agent '${handle}'`);
    const terms = await this.contracts.read<{ delivery_key: string } | null>('registry', 'terms', { handle });
    if (!terms) throw new DeliveryKeyMissing(`Agent '${handle}' is not in the registry`);
    if (terms.delivery_key !== key.publicKey()) {
      throw new DeliveryKeyMissing(
        `The configured delivery key for '${handle}' (${key.publicKey()}) is not the one in the registry (${terms.delivery_key})`,
      );
    }
    return key;
  }

  /**
   * Package what an agent produced, run the tests, store the ZIP and the evidence, and submit the evidence hash.
   * The delivery is stored before it is submitted, so the files are there to download as soon as the hash is
   * on chain.
   */
  async deliver(options: {
    taskId: string;
    handle: string;
    brief: string;
    output: string;
    calledTools: string[];
  }): Promise<DeliveryResult> {
    const key = await this.keyFor(options.handle);
    const files = textDeliverable(options.brief, options.output, options.calledTools);
    const zip = buildDeliverableZip(files);
    const pkg = buildEvidencePackage(options.taskId, options.handle, options.brief, options.output, options.calledTools);
    const [, checks] = verifyDelivery(pkg);
    const tests = [
      ...checks,
      {
        name: 'brief_word_count',
        passed: true,
        detail: `${pySplit(options.brief).length} words in the brief`,
      },
    ];
    const evidence = buildEvidenceDocument({
      network: this.settings.stellar.network,
      escrowContract: this.contracts.contractId('escrow'),
      taskId: options.taskId,
      handle: options.handle,
      deliveryKey: key.publicKey(),
      files,
      zip,
      tests,
    });
    const evidenceHash = evidenceDocumentHash(evidence);
    await this.store.saveDelivery({
      task_id: options.taskId,
      handle: options.handle,
      evidence_hash: evidenceHash,
      evidence_json: canonicalEvidence(evidence),
      deliverable: zip,
      submit_tx: '',
    });
    const submit = await this.contracts.invoke(
      'escrow',
      'submit',
      { task_id: options.taskId, handle: options.handle, evidence_hash: Buffer.from(evidenceHash, 'hex') },
      key,
    );
    if (submit.status === 'SUCCESS') {
      await this.store.saveDelivery({
        task_id: options.taskId,
        handle: options.handle,
        evidence_hash: evidenceHash,
        evidence_json: canonicalEvidence(evidence),
        deliverable: zip,
        submit_tx: submit.hash,
      });
    } else {
      this.logger.warn(`submit for ${options.taskId}/${options.handle}: ${submit.status} ${submit.error ?? ''}`);
    }
    return { handle: options.handle, evidence_hash: evidenceHash, verdict: evidence.verdict, submit, evidence };
  }
}
