import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { Account, Address, Keypair, xdr } from '@stellar/stellar-sdk';
import {
  compareCodePoints,
  errorWithType,
  pyJsonDumps,
  pySplit,
  pyStrip,
  pyStrRepr,
  RuntimeError,
  ValueError,
} from '@/marketplace/common/py';
import { scBool, scBytes, scStruct, scU64 } from '@/marketplace/stellar/scval-read';
import { MARKETPLACE_SETTINGS, type MarketplaceSettings } from '@/marketplace/config/settings';
import { StellarChain } from '@/marketplace/stellar/chain';
import {
  assemble,
  buildInvokeTx,
  ScVal,
  signAndSend,
  simulationError,
  simulationResult,
  type TxSubmission,
} from '@/marketplace/stellar/soroban';

/**
 * The attestation layer: what justifies a settlement. Port of
 * `research_agent.evidence`.
 *
 * Build an evidence package from what the agent produced, hash it, write the
 * verdict on-chain, and settle only if the chain says the verdict passed. The
 * hash binds the verdict to one deliverable, so neither side can swap the work
 * afterwards. The contract (`contracts/evidence-attestation`) is append-only.
 */
export const ENV_CONTRACT = 'EVIDENCE_CONTRACT';
export const MIN_OUTPUT_WORDS = 20;
export const MAX_COMPRESSION_RATIO_PCT = 200;
export const MIN_BRIEF_WORDS_FOR_RATIO = 100;
const FAILURE_PREFIXES = [
  'error',
  'exception',
  'traceback',
  'failed',
  'unable to',
  'i cannot',
  "i can't",
  "i'm sorry",
  'sorry,',
];

/** No evidence contract is configured; never to be read as "approved". */
export class EvidenceNotConfigured extends RuntimeError {
  override name = 'EvidenceNotConfigured';
}

export function evidenceContract(contractId?: string | null, env: Record<string, string | undefined> = process.env): string {
  const cid = (contractId || env[ENV_CONTRACT] || '').trim();
  if (!cid) {
    throw new EvidenceNotConfigured(
      `${ENV_CONTRACT} is not set. Settlement is gated on an on-chain attestation, so there is nothing ` +
        `to check against. Deploy contracts/evidence-attestation and set ${ENV_CONTRACT}.`,
    );
  }
  return cid;
}

export interface EvidencePackage {
  version: 1;
  task_id: string;
  agent_handle: string;
  brief: string;
  output: string;
  called_tools: string[];
  input_words: number;
  output_words: number;
  extra?: Record<string, unknown>;
}

export interface Check {
  name: string;
  passed: boolean;
  detail: string;
}

export interface Attestation {
  task_id: string;
  agent: string | null;
  evidence_hash: string | null;
  passed: boolean | null;
  attested_at: number | null;
}

/** Assemble what is being attested to: derived from the task only, reproducible by anyone. */
export function buildEvidencePackage(
  taskId: string,
  agentHandle: string,
  brief: string,
  output: string,
  calledTools?: unknown[] | null,
  extra?: Record<string, unknown> | null,
): EvidencePackage {
  const tools: string[] = [];
  for (const tool of calledTools ?? []) {
    let name: string;
    if (tool && typeof tool === 'object' && !Array.isArray(tool)) {
      const record = tool as Record<string, unknown>;
      name = String(record.name || record.tool || record.handle || '');
    } else {
      name = String(tool);
    }
    if (name) tools.push(name);
  }
  const pkg: EvidencePackage = {
    version: 1,
    task_id: taskId,
    agent_handle: agentHandle || '',
    brief: brief || '',
    output: output || '',
    called_tools: tools.sort(compareCodePoints),
    input_words: pySplit(brief || '').length,
    output_words: pySplit(output || '').length,
  };
  if (extra && Object.keys(extra).length) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(extra).sort(compareCodePoints)) sorted[String(key)] = extra[key];
    pkg.extra = sorted;
  }
  return pkg;
}

/** SHA-256 of the canonical JSON (sorted keys, compact, UTF-8, not ASCII-escaped). */
export function evidenceHash(pkg: EvidencePackage | Record<string, unknown>): Buffer {
  const canonical = pyJsonDumps(pkg, { sortKeys: true, compact: true, ensureAscii: false });
  return createHash('sha256').update(Buffer.from(canonical, 'utf8')).digest();
}

export function evidenceHashHex(pkg: EvidencePackage | Record<string, unknown>): string {
  return evidenceHash(pkg).toString('hex');
}

/** Structural verdict on a package: `[passed, checks]`. Not a judgement of correctness. */
export function verifyDelivery(
  pkg: Partial<EvidencePackage> | Record<string, unknown>,
  maxRatioPct = MAX_COMPRESSION_RATIO_PCT,
): [boolean, Check[]] {
  const output = pyStrip(String(pkg.output || ''));
  const firstLine = pyStrip(output.split('\n', 1)[0] ?? '').toLowerCase();
  const inWords = Math.trunc(Number(pkg.input_words || 0));
  const outWords = Math.trunc(Number(pkg.output_words || 0));
  const checks: Check[] = [];
  checks.push({
    name: 'delivered_something',
    passed: Boolean(output),
    detail: output ? `${outWords} words` : 'the output is empty',
  });
  const hit = FAILURE_PREFIXES.find((prefix) => firstLine.startsWith(prefix)) ?? null;
  checks.push({
    name: 'not_an_error_message',
    passed: hit === null,
    detail: hit === null ? 'ok' : `the output opens with ${pyStrRepr(hit)}`,
  });
  checks.push({
    name: 'long_enough_to_be_a_deliverable',
    passed: outWords >= MIN_OUTPUT_WORDS,
    detail: `${outWords} words, minimum ${MIN_OUTPUT_WORDS}`,
  });
  if (inWords >= MIN_BRIEF_WORDS_FOR_RATIO) {
    const ratio = Math.floor((outWords * 100) / inWords);
    checks.push({
      name: 'within_compression_limit',
      passed: ratio <= maxRatioPct,
      detail: `${ratio}% of the brief, limit ${maxRatioPct}%`,
    });
  } else {
    checks.push({
      name: 'within_compression_limit',
      passed: true,
      detail:
        `brief is ${inWords} words, under the ${MIN_BRIEF_WORDS_FOR_RATIO} ` +
        'needed for a ratio to mean anything — not measured',
    });
  }
  return [checks.every((check) => check.passed), checks];
}

function readStructFields(val: xdr.ScVal): Map<string, xdr.ScVal> {
  return scStruct(val);
}

@Injectable()
export class EvidenceClient {
  private readonly attesterCache = new Map<string, string>();

  constructor(
    private readonly chain: StellarChain,
    @Inject(MARKETPLACE_SETTINGS) private readonly settings: MarketplaceSettings,
  ) {}

  /** Record the verdict on-chain (also for a failing verdict: a refund needs its justification). */
  async attest(
    orchestrator: Keypair | null,
    taskId: string,
    agentAddress: string,
    hash: Buffer,
    passed: boolean,
    options: { contractId?: string | null; waitForConfirmation?: boolean } = {},
  ): Promise<TxSubmission> {
    if (hash.length !== 32) throw new ValueError(`evidence hash must be 32 bytes, got ${hash.length}`);
    const cid = evidenceContract(options.contractId);
    if (!orchestrator) throw new ValueError('attest needs a keypair');
    const server = this.chain.rpc();
    const source = await server.getAccount(orchestrator.publicKey());
    const tx = buildInvokeTx({
      source,
      passphrase: this.settings.stellar.passphrase,
      contractId: cid,
      fn: 'attest',
      params: [ScVal.string(taskId), ScVal.address(agentAddress), ScVal.bytes(hash), ScVal.bool(Boolean(passed))],
      baseFee: 1000,
      timeout: 60,
    });
    const sim = await server.simulateTransaction(tx);
    const error = simulationError(sim);
    if (error) {
      if (error.includes('Error(Contract, #3)')) {
        return {
          hash: null,
          status: 'ALREADY_ATTESTED',
          error: 'this task already has an attestation; attestations are append-only',
        };
      }
      throw new RuntimeError(`attest simulate error: ${error}`);
    }
    return signAndSend(server, assemble(tx, sim), orchestrator, options.waitForConfirmation ?? true);
  }

  /** The attester, read from the contract once and cached (it cannot change after `init`). */
  private async attesterAddress(contractId: string): Promise<string> {
    const cached = this.attesterCache.get(contractId);
    if (cached) return cached;
    const server = this.chain.rpc();
    const probe = Keypair.random().publicKey();
    let source: Account;
    try {
      source = await server.getAccount(probe);
    } catch {
      source = new Account(probe, '0');
    }
    const tx = buildInvokeTx({
      source,
      passphrase: this.settings.stellar.passphrase,
      contractId,
      fn: 'attester',
      params: [],
      baseFee: 1000,
      timeout: 60,
    });
    const sim = await server.simulateTransaction(tx);
    const error = simulationError(sim);
    const result = simulationResult(sim);
    if (error || !result) throw new RuntimeError(`cannot read the contract's attester: ${error ?? 'None'}`);
    const addr = result.type === 'scvAddress' ? Address.fromScVal(result).toString() : null;
    if (!addr) throw new RuntimeError('the evidence contract has no attester: not initialised');
    this.attesterCache.set(contractId, addr);
    return addr;
  }

  private async simulateRead(fn: string, params: xdr.ScVal[], contractId?: string | null): Promise<xdr.ScVal | null> {
    const cid = evidenceContract(contractId);
    const server = this.chain.rpc();
    const attester = await this.attesterAddress(cid);
    const source = await server.getAccount(attester);
    const tx = buildInvokeTx({
      source,
      passphrase: this.settings.stellar.passphrase,
      contractId: cid,
      fn,
      params,
      baseFee: 1000,
      timeout: 60,
    });
    const sim = await server.simulateTransaction(tx);
    if (simulationError(sim)) return null;
    return simulationResult(sim);
  }

  /** The attestation for a task, or null. Null is never an approval. */
  async getAttestation(taskId: string, contractId?: string | null): Promise<Attestation | null> {
    const val = await this.simulateRead('get_attestation', [ScVal.string(taskId)], contractId);
    if (!val || val.type === 'scvVoid') return null;
    let fields: Map<string, xdr.ScVal>;
    try {
      fields = readStructFields(val);
    } catch {
      return null;
    }
    const agent = fields.get('agent');
    const hash = fields.get('evidence_hash');
    const passed = fields.get('passed');
    const at = fields.get('attested_at');
    return {
      task_id: taskId,
      agent: agent ? Address.fromScVal(agent).toString() : null,
      evidence_hash: hash ? scBytes(hash).toString('hex') : null,
      passed: passed ? scBool(passed) : null,
      attested_at: at ? scU64(at) : null,
    };
  }

  async hasPassingAttestation(taskId: string, contractId?: string | null): Promise<boolean> {
    const val = await this.simulateRead('has_passing_attestation', [ScVal.string(taskId)], contractId);
    if (!val) return false;
    try {
      return scBool(val);
    } catch {
      return false;
    }
  }

  async matchesEvidence(taskId: string, hash: Buffer, contractId?: string | null): Promise<boolean> {
    if (hash.length !== 32) return false;
    const val = await this.simulateRead('matches_evidence', [ScVal.string(taskId), ScVal.bytes(hash)], contractId);
    if (!val) return false;
    try {
      return scBool(val);
    } catch {
      return false;
    }
  }

  /**
   * Whether the chain justifies paying for this deliverable. Fails closed on
   * every uncertainty: no layer, unreadable, no attestation, failing verdict,
   * or a hash for different evidence.
   */
  async settlementAllowed(
    taskId: string,
    pkg: EvidencePackage | Record<string, unknown>,
    contractId?: string | null,
  ): Promise<[boolean, string]> {
    const want = evidenceHash(pkg).toString('hex');
    let record: Attestation | null;
    try {
      record = await this.getAttestation(taskId, contractId);
    } catch (error) {
      if (error instanceof EvidenceNotConfigured) return [false, `no attestation layer configured: ${error.message}`];
      return [false, `could not read the attestation (${errorWithType(error)})`];
    }
    if (record === null) return [false, 'no attestation on chain for this task'];
    if (!record.passed) return [false, 'the attestation records a failing verdict'];
    const onChain = (record.evidence_hash || '').toLowerCase();
    if (onChain !== want) {
      return [
        false,
        `the attestation is for different evidence (chain ${onChain.slice(0, 16)}…, deliverable ${want.slice(0, 16)}…)`,
      ];
    }
    return [true, `attestation passed, evidence hash matches (${want.slice(0, 16)}…), attested at ${record.attested_at ?? 'None'}`];
  }
}
