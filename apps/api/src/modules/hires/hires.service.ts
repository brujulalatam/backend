import { Inject, Injectable, Logger } from '@nestjs/common';
import { ApiError, attempt, type Page, type PageWindow, pageOf } from '@brujula/http';
import type { Keypair } from '@stellar/stellar-sdk';
import type { PaidCall } from '@/access/paid.guard';
import { errorMessage, nowSeconds, pyFloatStr, uuidHex } from '@/marketplace/common/py';
import { formatUsdc, parseUsdc } from '@/marketplace/common/usdc';
import { MARKETPLACE_SETTINGS, type MarketplaceSettings } from '@/marketplace/config/settings';
import { StellarChain } from '@/marketplace/stellar/chain';
import { EscrowClient } from '@/marketplace/stellar/escrow';
import { type EscrowDeposit, isServerIssuedTaskId, readEscrowDeposit } from '@/marketplace/stellar/escrow-deposit';
import { agent8004Id, DEFAULT_TESTNET_REGISTRY, Identity8004 } from '@/marketplace/stellar/identity';
import { Orchestrator } from '@/marketplace/stellar/orchestrator';
import { readSigned, sendSigned } from '@/marketplace/stellar/relay';
import { stroopsToXlm, type ToolEntry, ToolRegistry } from '@/marketplace/stellar/tool-registry';
import { TaskConflictError, type TaskRecord, TaskRecords } from '@/marketplace/store/task-records';
import { TaskStore } from '@/marketplace/store/task-store';
import { EscrowPayments } from '@/marketplace/x402/escrow-payments';
import { hireOf, settlementStatusOf } from '@/modules/hires/hire-view';
import type { AgentIdentity, DepositRequest, Hire, HireEscrow, PreparedDeposit, PublicHire, SignedDeposit } from '@/modules/hires/hires.interfaces';
import { explorer } from '@/modules/shared/explorer';

/** How long an agent has once it is hired. */
const HIRE_SECONDS = 300;

@Injectable()
export class HiresService {
  private readonly logger = new Logger('Hires');

  constructor(
    private readonly registry: ToolRegistry,
    private readonly records: TaskRecords,
    private readonly store: TaskStore,
    private readonly escrow: EscrowClient,
    private readonly escrows: EscrowPayments,
    private readonly identity: Identity8004,
    private readonly orchestrator: Orchestrator,
    private readonly chain: StellarChain,
    @Inject(MARKETPLACE_SETTINGS) private readonly settings: MarketplaceSettings,
  ) {}

  async list(window: PageWindow): Promise<Page<PublicHire>> {
    const { items, total } = await this.store.listWithEscrow(window);
    const pages = explorer(this.settings.stellar.network);
    const view = (row: Record<string, unknown>): PublicHire => ({
      task_id: String(row.task_id),
      agent: String(row.agent_handle ?? ''),
      status: String(row.status ?? ''),
      settlement_status: settlementStatusOf(row),
      deadline_unix: Number(row.deadline_unix ?? 0),
      created_at: Number(row.created_at ?? 0),
      escrow_tx: String(row.escrow_tx),
      escrow_tx_url: pages.tx(String(row.escrow_tx)),
      refund_tx: row.refund_tx_hash ? String(row.refund_tx_hash) : null,
    });
    return pageOf(items.map(view), total, window);
  }

  async get(wallet: string, taskId: string): Promise<Hire> {
    return hireOf(await this.own(wallet, taskId));
  }

  /** The job, only for the wallet that paid for it. A job without a wallet is nobody's. */
  async own(wallet: string, taskId: string): Promise<TaskRecord> {
    const task = await this.records.load(taskId, wallet);
    if (!task || task.is_team) throw new ApiError('not_found');
    return task;
  }

  async create({ wallet }: PaidCall, { agent, task }: { agent: string; task: string }): Promise<Hire> {
    const tool = await this.agent(agent);
    const taskId = uuidHex();
    const deadline = Math.trunc(nowSeconds()) + HIRE_SECONDS;
    const payer = this.orchestrator.keypair();
    const locked = payer && (await this.escrow.createEscrow(payer, tool.agent, pyFloatStr(stroopsToXlm(tool.rate_stroops)), deadline));
    if (payer) this.claim(payer, taskId, agent, deadline);
    const saved = await this.records.save(taskId, {
      task_id: taskId,
      wallet_address: wallet,
      agent_handle: agent,
      agent_capabilities: tool.capabilities,
      task,
      balance_id: locked?.balanceId ?? null,
      escrow_tx: locked?.balanceId ? locked.txHash : null,
      deadline_unix: deadline,
      status: 'pending',
      result: null,
    });
    return hireOf(saved!);
  }

  async prepareDeposit({ wallet, amount_usdc, agent, deadline_seconds }: DepositRequest): Promise<PreparedDeposit> {
    const contract = this.settings.x402.escrowContract;
    if (!contract) throw new ApiError('not_configured');
    const identity = agent === undefined ? null : await this.identityOf(await this.agent(agent));
    const taskId = identity ? uuidHex() : `x402-${uuidHex().slice(0, 12)}`;
    const deadlineUnix = Math.trunc(nowSeconds()) + deadline_seconds;
    const units = parseUsdc(amount_usdc);
    const built = await this.escrow
      .buildEscrowTx({
        clientPublic: wallet,
        // The orchestrator settles what it can receive; without one, the agent itself is named.
        agentPublic: this.orchestrator.publicKeyOrNull() ?? identity?.payment_address ?? wallet,
        amountStroops: Number(units),
        deadlineUnix,
        taskId,
      })
      .catch((cause: unknown) => {
        throw new ApiError('transaction_not_built', { cause, data: { reason: errorMessage(cause) } });
      });
    return {
      unsigned_xdr: built.unsigned_xdr,
      contract_id: contract,
      function: 'create_escrow',
      source: wallet,
      network_passphrase: this.settings.stellar.passphrase,
      other_signers: [],
      task_id: taskId,
      amount_usdc: formatUsdc(units),
      deadline_unix: deadlineUnix,
      agent_identity: identity,
    };
  }

  /** What the signed transaction does is checked before it is sent, and what the job says comes from it. */
  async submitDeposit(wallet: string, { signed_xdr, agent = '', task = '', link_to }: SignedDeposit): Promise<Hire> {
    const linked = link_to ? await this.own(wallet, link_to) : null;
    const tool = await this.agent(linked ? String(linked.agent_handle) : agent);
    const deposit = this.readDeposit(wallet, signed_xdr);
    const price = await this.requireTerms(deposit, tool);
    if (!linked) await this.requireNewId(deposit.taskId);

    const { envelope } = readSigned(signed_xdr, this.settings.stellar.passphrase);
    const { hash } = await sendSigned(this.chain.rpc(), envelope);
    // A deposit the network has not confirmed is kept, so it is not lost, but its job cannot run until it is.
    const verified = await this.escrows.depositConfirmed(deposit.taskId, wallet, { minStroops: price, attempts: 3, intervalMs: 2_000 });
    const deadline = Math.trunc(nowSeconds()) + HIRE_SECONDS;
    const orchestrator = this.orchestrator.keypair();
    if (orchestrator) this.claim(orchestrator, deposit.taskId, tool.handle, deadline);

    if (linked) {
      await this.records.update(linked.task_id, { escrow_tx: hash, escrow_task_id: deposit.taskId, escrow_verified: verified });
      return this.get(wallet, linked.task_id);
    }
    const saved = await this.records
      .save(deposit.taskId, {
        task_id: deposit.taskId,
        wallet_address: wallet,
        agent_handle: agent,
        agent_capabilities: tool.capabilities,
        task,
        balance_id: null,
        escrow_tx: hash,
        deadline_unix: deadline,
        status: 'pending',
        result: null,
        escrow_task_id: deposit.taskId,
        escrow_verified: verified,
      })
      .catch((error: unknown) => {
        if (error instanceof TaskConflictError) throw new ApiError('task_id_in_use');
        throw error;
      });
    return hireOf(saved!);
  }

  async escrowOf(taskId: string): Promise<HireEscrow> {
    const entry: Record<string, unknown> = await this.escrow.getEscrowStatus(taskId).catch((cause: unknown) => {
      throw new ApiError('escrow_unreadable', { cause });
    });
    const task = await this.records.load(taskId);
    const contract = this.settings.x402.escrowContract;
    const read = <T>(value: unknown, as: (value: unknown) => T): T | null => (value === undefined ? null : as(value));
    return {
      task_id: taskId,
      on_chain: entry.status !== 'not_found',
      escrow_status: read(entry.escrow_status, String),
      client: read(entry.client, String),
      agent: read(entry.agent, String),
      amount_usdc: read(entry.amount, String),
      deadline_unix: read(entry.deadline, Number),
      settlement_status: task && settlementStatusOf(task),
      contract_id: contract ?? null,
      contract_url: contract ? explorer(this.settings.stellar.network).contract(contract) : null,
    };
  }

  async linkEscrow(wallet: string, taskId: string, escrowTx: string): Promise<Hire> {
    await this.own(wallet, taskId);
    // Not to be believed until the network says so: running the job asks it again.
    await this.records.update(taskId, { escrow_tx: escrowTx, escrow_verified: false });
    return this.get(wallet, taskId);
  }

  /** The least a deposit for this job may hold. */
  async priceOf(task: TaskRecord): Promise<bigint> {
    return priceOf(await this.agent(String(task.agent_handle)));
  }

  private async agent(handle: string): Promise<ToolEntry> {
    const tool = await this.registry.find(handle);
    if (!tool) throw new ApiError('agent_not_found');
    return tool;
  }

  /** Where the agent is paid, from the 8004 registry when it is there: one the client can read without us. */
  private async identityOf(tool: ToolEntry): Promise<AgentIdentity> {
    const id = agent8004Id(tool.handle);
    const [paymentAddress, source] = await this.identity.resolvePaymentAddress(id, this.orchestrator.publicKeyOrNull() ?? tool.agent);
    return {
      agent: tool.handle,
      agent_id_8004: id,
      payment_address: paymentAddress,
      address_source: source,
      registry: process.env.IDENTITY_8004_CONTRACT || DEFAULT_TESTNET_REGISTRY,
    };
  }

  private readDeposit(wallet: string, signedXdr: string): EscrowDeposit {
    const { passphrase } = this.settings.stellar;
    const deposit = attempt(() => readEscrowDeposit(signedXdr, passphrase, this.settings.x402.escrowContract ?? ''));
    if (!deposit) throw new ApiError('deposit_invalid');
    if (deposit.source !== wallet || deposit.client !== wallet) throw new ApiError('wallet_mismatch');
    return deposit;
  }

  /** It pays who it should, and enough. Returns the least it had to be. */
  private async requireTerms(deposit: EscrowDeposit, tool: ToolEntry): Promise<bigint> {
    const expected = this.orchestrator.publicKeyOrNull() ?? (await this.identityOf(tool)).payment_address;
    if (deposit.agent !== expected) throw new ApiError('deposit_invalid', { data: { reason: 'it does not pay the expected account' } });
    const price = priceOf(tool);
    if (deposit.amountStroops < price) {
      throw new ApiError('deposit_invalid', { data: { reason: 'it is less than the price of the agent', price_usdc: formatUsdc(price) } });
    }
    return price;
  }

  private async requireNewId(taskId: string): Promise<void> {
    if (!isServerIssuedTaskId(taskId)) throw new ApiError('deposit_invalid', { data: { reason: 'its task id was not made here' } });
    if (await this.store.getTask(taskId)) throw new ApiError('task_id_in_use');
  }

  /** Tells the registry that the agent took the job. Nothing depends on it, so nobody waits for it. */
  private claim(orchestrator: Keypair, taskId: string, handle: string, deadline: number): void {
    void this.registry.submitClaimTask(orchestrator, taskId, handle, deadline).catch((error: unknown) => {
      this.logger.warn(`claim_task failed for ${taskId}: ${errorMessage(error)}`);
    });
  }
}

const priceOf = (tool: ToolEntry) => BigInt(Math.max(1, Math.trunc(tool.rate_stroops)));
