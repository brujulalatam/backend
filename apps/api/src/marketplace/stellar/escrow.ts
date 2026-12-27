import { Inject, Injectable } from '@nestjs/common';
import { attempt } from '@brujula/http';
import {
  Account,
  Address,
  Asset,
  Claimant,
  type Keypair,
  Operation,
  scValToBigInt,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';
import { RuntimeError, ValueError } from '@/marketplace/common/py';
import { scStruct, scU64 } from '@/marketplace/stellar/scval-read';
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
 * Client for the `usdc-escrow` Soroban contract, plus the legacy XLM
 * claimable-balance escrow. Port of `research_agent.escrow`.
 *
 * Signing modes (`ORCHESTRATOR_SIGNING_MODE`, read at call time):
 * - `single` (default): the orchestrator hot key signs and submits.
 * - `external`: multisig / hardware wallet; the auto-sign helpers refuse and
 *   callers use the `buildUnsigned*` family plus `submitSignedXdr`.
 */
export const STROOPS_PER_UNIT = 10_000_000;
export const ESCROW_STATUSES = ['Created', 'Released', 'Refunded', 'Settled'] as const;
const NULL_ACCOUNT = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';

export type SigningMode = 'single' | 'external';

export function signingMode(env: Record<string, string | undefined> = process.env): SigningMode {
  const value = (env.ORCHESTRATOR_SIGNING_MODE ?? 'single').toLowerCase();
  if (value !== 'single' && value !== 'external') throw new ValueError(`'${value}' is not a valid SigningMode`);
  return value;
}

export type EscrowStatus = Record<string, unknown> & { task_id: string; status: string };

/** Decode the EscrowEntry struct `get_escrow` returns. A decode failure is reported, not raised. */
export function parseEscrowEntry(taskId: string, resultXdr: string): EscrowStatus {
  const found = { task_id: taskId, status: 'found', raw_xdr: resultXdr };
  const decode = (): EscrowStatus => {
    const fields = scStruct(xdr.ScVal.fromXdr(resultXdr, 'base64'));
    const need = (name: string): xdr.ScVal => {
      const field = fields.get(name);
      if (!field) throw new ValueError(`KeyError: '${name}'`);
      return field;
    };
    const amountVal = need('amount');
    if (amountVal.type !== 'scvI128') throw new ValueError('amount is not an i128');
    const amountStroops = scValToBigInt(amountVal);
    const statusVal = need('status');
    const statusVec = statusVal.type === 'scvVec' ? statusVal.vec : null;
    const head = statusVec?.[0];
    if (!head || head.type !== 'scvSymbol') throw new ValueError('status is not an enum');
    const deadlineVal = need('deadline');
    const client = Address.fromScVal(need('client')).toString();
    const agent = Address.fromScVal(need('agent')).toString();
    const amountNumber = Number(amountStroops);
    return {
      ...found,
      escrow_status: head.sym.toString(),
      client,
      agent,
      amount_stroops: Number.isSafeInteger(amountNumber) ? amountNumber : amountStroops.toString(),
      amount: formatUnits(amountStroops),
      deadline: scU64(deadlineVal),
    };
  };
  return attempt(decode) ?? { ...found, parse_error: 'this is not an escrow entry' };
}

/** `f"{stroops / 10_000_000:.7f}"`, exact for any i128. */
function formatUnits(stroops: bigint): string {
  const negative = stroops < 0n;
  const abs = negative ? -stroops : stroops;
  const whole = abs / 10_000_000n;
  const frac = (abs % 10_000_000n).toString().padStart(7, '0');
  return `${negative ? '-' : ''}${whole}.${frac}`;
}

export function splitsToScVal(splits: [string, number | bigint][]): xdr.ScVal {
  return ScVal.vec(splits.map(([addr, amount]) => ScVal.struct({ addr: ScVal.address(addr), amount: ScVal.i128(amount) })));
}

@Injectable()
export class EscrowClient {
  constructor(
    private readonly chain: StellarChain,
    @Inject(MARKETPLACE_SETTINGS) private readonly settings: MarketplaceSettings,
  ) {}

  private escrowContract(override?: string | null): string {
    return (override || this.settings.x402.escrowContract) as string;
  }

  /**
   * Legacy XLM escrow: a claimable balance the agent can claim before the
   * deadline and the orchestrator can reclaim after it. Returns the balance
   * id and the transaction hash.
   */
  async createEscrow(
    orchestrator: Keypair,
    agentPublic: string,
    amountXlm: string,
    deadlineUnix: number,
  ): Promise<{ balanceId: string; txHash: string }> {
    const horizon = this.chain.horizon();
    const account = await horizon.loadAccount(orchestrator.publicKey());
    const before = Claimant.predicateBeforeAbsoluteTime(String(Math.trunc(deadlineUnix)));
    const claimants = [
      new Claimant(agentPublic, before),
      new Claimant(orchestrator.publicKey(), Claimant.predicateNot(before)),
    ];
    const tx = new TransactionBuilder(account, { fee: '100', networkPassphrase: this.settings.stellar.passphrase })
      .addOperation(Operation.createClaimableBalance({ asset: Asset.native(), amount: amountXlm, claimants }))
      .setTimeout(30)
      .build();
    tx.sign(orchestrator);
    const resp = await horizon.submitTransaction(tx);
    const resultXdr = (resp as { result_xdr?: string }).result_xdr ?? '';
    return { balanceId: extractBalanceId(resultXdr), txHash: (resp as { hash?: string }).hash ?? '' };
  }

  private async buildUnsignedInvoke(
    sourcePublic: string,
    fn: string,
    params: xdr.ScVal[],
    escrowContract?: string | null,
    timeoutSeconds = 300,
  ): Promise<Record<string, unknown>> {
    const contract = this.escrowContract(escrowContract);
    const server = this.chain.rpc();
    const source = await server.getAccount(sourcePublic);
    const tx = buildInvokeTx({
      source,
      passphrase: this.settings.stellar.passphrase,
      contractId: contract,
      fn,
      params,
      baseFee: 100,
      timeout: timeoutSeconds,
    });
    const sim = await server.simulateTransaction(tx);
    const error = simulationError(sim);
    if (error) throw new RuntimeError(`Soroban simulate error for ${fn}: ${error}`);
    return {
      unsigned_xdr: assemble(tx, sim).toXDR(),
      function: fn,
      escrow_contract: contract,
      min_resource_fee: 'minResourceFee' in sim ? (sim.minResourceFee ?? null) : null,
    };
  }

  /** Submit a fully signed envelope (multisig flow). Returns the hash. */
  async submitSignedXdr(signedXdr: string): Promise<string> {
    const envelope = TransactionBuilder.fromXDR(signedXdr, this.settings.stellar.passphrase);
    const resp = await this.chain.rpc().sendTransaction(envelope);
    return resp.hash;
  }

  private async submitInvoke(
    orchestrator: Keypair,
    fn: string,
    params: xdr.ScVal[],
    options: { escrowContract?: string | null; waitForConfirmation?: boolean } = {},
  ): Promise<TxSubmission> {
    if (signingMode() === 'external') {
      throw new RuntimeError(
        `Auto-signing for '${fn}' is disabled because ORCHESTRATOR_SIGNING_MODE=external. ` +
          'Use the build_unsigned_* helpers and submit the co-signed XDR via submit_signed_xdr().',
      );
    }
    const server = this.chain.rpc();
    const source = await server.getAccount(orchestrator.publicKey());
    const tx = buildInvokeTx({
      source,
      passphrase: this.settings.stellar.passphrase,
      contractId: this.escrowContract(options.escrowContract),
      fn,
      params,
      baseFee: 1000,
      timeout: 60,
    });
    const sim = await server.simulateTransaction(tx);
    const error = simulationError(sim);
    if (error) throw new RuntimeError(`Soroban simulate error for ${fn}: ${error}`);
    return signAndSend(server, assemble(tx, sim), orchestrator, options.waitForConfirmation ?? true);
  }

  buildUnsignedRefund(sourcePublic: string, taskId: string, escrowContract?: string) {
    return this.buildUnsignedInvoke(sourcePublic, 'refund_to_client', [ScVal.string(taskId)], escrowContract);
  }

  buildUnsignedSettle(sourcePublic: string, taskId: string, agentAmountStroops: number, escrowContract?: string) {
    return this.buildUnsignedInvoke(
      sourcePublic,
      'settle',
      [ScVal.string(taskId), ScVal.i128(agentAmountStroops)],
      escrowContract,
    );
  }

  buildUnsignedSettleTeam(sourcePublic: string, taskId: string, splits: [string, number][], escrowContract?: string) {
    return this.buildUnsignedInvoke(
      sourcePublic,
      'settle_team',
      [ScVal.string(taskId), splitsToScVal(splits)],
      escrowContract,
    );
  }

  /** Refund escrowed USDC to the client (permissionless after the deadline). */
  refundEscrow(
    orchestrator: Keypair,
    taskId: string,
    options: { escrowContract?: string | null; waitForConfirmation?: boolean } = {},
  ): Promise<TxSubmission> {
    return this.submitInvoke(orchestrator, 'refund_to_client', [ScVal.string(taskId)], options);
  }

  /** Settle a single-agent escrow: the agent gets `agentAmountStroops`, the client the rest. */
  settleEscrow(
    orchestrator: Keypair,
    taskId: string,
    agentAmountStroops: number,
    options: { escrowContract?: string | null; waitForConfirmation?: boolean } = {},
  ): Promise<TxSubmission> {
    return this.submitInvoke(orchestrator, 'settle', [ScVal.string(taskId), ScVal.i128(agentAmountStroops)], options);
  }

  /** Settle a team escrow: each agent gets its share, the client the rest. */
  settleTeamEscrow(
    orchestrator: Keypair,
    taskId: string,
    splits: [string, number][],
    options: { escrowContract?: string | null; waitForConfirmation?: boolean } = {},
  ): Promise<TxSubmission> {
    return this.submitInvoke(orchestrator, 'settle_team', [ScVal.string(taskId), splitsToScVal(splits)], options);
  }

  /** Read an escrow entry (simulation only, no key). `not_found` also covers an evicted entry. */
  async getEscrowStatus(taskId: string, escrowContract?: string | null): Promise<EscrowStatus> {
    const server = this.chain.rpc();
    const tx = buildInvokeTx({
      source: new Account(NULL_ACCOUNT, '0'),
      passphrase: this.settings.stellar.passphrase,
      contractId: this.escrowContract(escrowContract),
      fn: 'get_escrow',
      params: [ScVal.string(taskId)],
      baseFee: 100,
      timeout: 30,
    });
    const sim = await server.simulateTransaction(tx);
    const error = simulationError(sim);
    if (error) return { task_id: taskId, status: 'not_found', error };
    const result = simulationResult(sim);
    if (!result) return { task_id: taskId, status: 'not_found' };
    return parseEscrowEntry(taskId, result.toXDR('base64'));
  }

  /** Unsigned `create_escrow(client, agent, amount, deadline, task_id)` for the client to sign. */
  async buildEscrowTx(input: {
    clientPublic: string;
    agentPublic: string;
    amountStroops: number;
    deadlineUnix: number;
    taskId: string;
  }): Promise<{ unsigned_xdr: string; task_id: string; deadline: number; amount_stroops: number }> {
    const server = this.chain.rpc();
    const source = await server.getAccount(input.clientPublic);
    const tx = buildInvokeTx({
      source,
      passphrase: this.settings.stellar.passphrase,
      contractId: this.escrowContract(),
      fn: 'create_escrow',
      params: [
        ScVal.address(input.clientPublic),
        ScVal.address(input.agentPublic),
        ScVal.i128(input.amountStroops),
        ScVal.u64(input.deadlineUnix),
        ScVal.string(input.taskId),
      ],
      baseFee: 100,
      timeout: 300,
    });
    const sim = await server.simulateTransaction(tx);
    const error = simulationError(sim);
    if (error) throw new RuntimeError(`Escrow tx simulation failed: ${error}`);
    return {
      unsigned_xdr: assemble(tx, sim).toXDR(),
      task_id: input.taskId,
      deadline: input.deadlineUnix,
      amount_stroops: input.amountStroops,
    };
  }
}

/** The claimable balance id (hex of the ClaimableBalanceID XDR) from a create result. */
export function extractBalanceId(resultXdr: string): string {
  if (!resultXdr) throw new RuntimeError('No result_xdr in response');
  const result = xdr.TransactionResult.fromXdr(resultXdr, 'base64').result;
  const results = result.type === 'txSuccess' || result.type === 'txFailed' ? result.results : null;
  const first = results?.[0];
  if (!first) throw new RuntimeError('No operation results');
  if (first.type !== 'opInner') throw new RuntimeError(`Unexpected operation result: ${first.type}`);
  const tr = first.tr;
  if (tr.type === 'createClaimableBalance') {
    const created = tr.createClaimableBalanceResult;
    if (created.type !== 'createClaimableBalanceSuccess') {
      throw new RuntimeError(`create_claimable_balance failed: ${created.type}`);
    }
    return created.balanceId.toXdr('hex');
  }
  throw new RuntimeError(`Unexpected operation type: ${tr.type}`);
}
