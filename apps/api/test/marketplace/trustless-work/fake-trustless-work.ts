import {
  Account,
  Address,
  Asset,
  Contract,
  Keypair,
  Operation,
  scValToNative,
  StrKey,
  type Transaction,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';
import { ScVal } from '@/marketplace/stellar/soroban';
import type { EscrowRecord } from '@/marketplace/trustless-work/escrow-state';
import { type Harness, json } from '@test/marketplace/support/app';

export const API = 'https://dev.api.trustlesswork.com';
export const API_KEY = 'test-api-key';
const DEPLOYER = StrKey.encodeContract(Buffer.alloc(32, 9));
const FEE_ACCOUNT = Keypair.random().publicKey();
export const WASM_HASH = Buffer.alloc(32, 7);

interface FakeContract {
  escrow: EscrowRecord;
  balance: bigint;
}

type Args = unknown[];
/** A request body, as the client sent it. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Body = Record<string, any>;

export function escrowScVal(escrow: EscrowRecord): xdr.ScVal {
  return ScVal.struct({
    engagement_id: ScVal.string(escrow.engagement_id),
    title: ScVal.string(escrow.title),
    description: ScVal.string(escrow.description),
    amount: ScVal.i128(escrow.amount),
    platform_fee: ScVal.u32(escrow.platform_fee),
    receiver_memo: ScVal.u32(0),
    roles: ScVal.struct(Object.fromEntries(Object.entries(escrow.roles).map(([role, address]) => [role, ScVal.address(address)]))),
    milestones: ScVal.vec(
      escrow.milestones.map((milestone) =>
        ScVal.struct({
          description: ScVal.string(milestone.description),
          status: ScVal.string(milestone.status),
          evidence: ScVal.string(milestone.evidence),
          approved: ScVal.bool(milestone.approved),
        }),
      ),
    ),
    flags: ScVal.struct({
      disputed: ScVal.bool(escrow.flags.disputed),
      released: ScVal.bool(escrow.flags.released),
      resolved: ScVal.bool(escrow.flags.resolved),
    }),
    trustline: ScVal.struct({ address: ScVal.address(escrow.trustline.address) }),
  });
}

/**
 * Trustless Work's API and the V1 contract behind it, in memory: the endpoints answer real unsigned
 * transactions, and sending a signed one applies the rules the contract enforces.
 */
export class FakeTrustlessWork {
  readonly contracts = new Map<string, FakeContract>();
  /** USDC of accounts. Null: no trustline. */
  readonly balances = new Map<string, bigint | null>();
  /** Every contract call sent, in order: `fn:signer`. */
  readonly sent: string[] = [];
  /** Change what the API answers before the transaction is built. */
  tamper: ((call: { contract: string; fn: string; args: xdr.ScVal[]; transfer?: xdr.ScVal[] }) => void) | null = null;
  /** The code the deployed contracts run, whatever the deploy asked for. */
  code: Buffer = WASM_HASH;
  /** Refuse to send these functions, as an outage would. */
  readonly down = new Set<string>();
  private readonly results = new Map<string, { status: string; returnValue?: xdr.ScVal }>();
  private readonly token: string;
  private readonly passphrase: string;
  private next = 1;

  constructor(private readonly h: Harness) {
    this.token = h.settings.trustlessWork.usdcContract;
    this.passphrase = h.settings.stellar.passphrase;
    h.chain.http.on('POST', API, async (url, init) => {
      if (new Headers(init.headers).get('x-api-key') !== API_KEY) return json({ message: 'Unauthorized' }, 401);
      const body = JSON.parse(String(init.body)) as Body;
      const path = url.slice(API.length);
      if (path === '/helper/send-transaction') return this.send(body.signedXdr as string);
      return json({ status: 'SUCCESS', unsignedTransaction: this.build(path, body) }, 201);
    });
    h.chain.rpcStub.simulateTransaction.mockImplementation(async (tx: Transaction) => this.simulate(tx));
    h.chain.rpcStub.getLedgerEntries.mockImplementation(async (key: xdr.LedgerKey) => ({ latestLedger: 1, entries: this.instance(key) }));
    h.chain.rpcStub.getTransaction.mockImplementation(async (hash: string) => this.results.get(hash) ?? { status: 'NOT_FOUND' });
  }

  /** The ledger entry that says which code a contract runs. */
  private instance(key: xdr.LedgerKey): unknown[] {
    const id = [...this.contracts.keys()].find((contract) => new Contract(contract).getFootprint().toXDR('base64') === key.toXDR('base64'));
    if (!id) return [];
    const val = xdr.ScVal.scvContractInstance(
      new xdr.ScContractInstance({ executable: xdr.ContractExecutable.contractExecutableWasm(this.code), storage: null }),
    );
    return [{ key, val: { type: 'contractData', contractData: { val } } }];
  }

  private build(path: string, body: Body): string {
    const units = (usdc: number) => BigInt(Math.round(usdc * 1e7));
    const call = (fn: string, signer: string, args: xdr.ScVal[], transfer?: xdr.ScVal[]) =>
      this.envelope({ contract: String(body.contractId), fn, args, transfer }, signer);
    switch (path) {
      case '/deployer/single-release': {
        const escrow: EscrowRecord = {
          engagement_id: body.engagementId,
          title: body.title,
          description: body.description,
          amount: units(body.amount),
          platform_fee: body.platformFee * 100,
          roles: {
            approver: body.roles.approver,
            service_provider: body.roles.serviceProvider,
            platform: body.roles.platformAddress,
            release_signer: body.roles.releaseSigner,
            dispute_resolver: body.roles.disputeResolver,
            receiver: body.roles.receiver,
          },
          milestones: body.milestones.map((m: { description: string }) => ({ ...m, status: 'pending', evidence: '', approved: false })),
          flags: { disputed: false, released: false, resolved: false },
          // The API takes the issuer and stores the token contract it finds.
          trustline: { address: new Asset(body.trustline.symbol, body.trustline.address).contractId(this.passphrase) },
        };
        const args = [
          ScVal.address(body.signer),
          ScVal.bytes(WASM_HASH),
          ScVal.bytes(Buffer.alloc(32, this.next)),
          xdr.ScVal.scvSymbol('initialize_escrow'),
          ScVal.vec([escrowScVal(escrow)]),
          ScVal.vec([]),
        ];
        return this.envelope({ contract: DEPLOYER, fn: 'tw_new_single_release_escrow', args }, body.signer);
      }
      case '/escrow/single-release/fund-escrow': {
        const amount = ScVal.i128(units(body.amount));
        const signer = ScVal.address(body.signer);
        const { escrow } = this.contracts.get(body.contractId)!;
        return call('fund_escrow', body.signer, [signer, escrowScVal(escrow), amount], [signer, ScVal.address(body.contractId), amount]);
      }
      case '/escrow/single-release/approve-milestone':
        return call('approve_milestone', body.approver, [ScVal.u32(Number(body.milestoneIndex)), ScVal.address(body.approver)]);
      case '/escrow/single-release/release-funds':
        return call('release_funds', body.releaseSigner, [ScVal.address(body.releaseSigner), ScVal.address(FEE_ACCOUNT)]);
      case '/escrow/single-release/change-milestone-status':
        return call('change_milestone_status', body.serviceProvider, [
          ScVal.u32(Number(body.milestoneIndex)),
          ScVal.string(body.newStatus),
          ScVal.string(body.newEvidence),
          ScVal.address(body.serviceProvider),
        ]);
      case '/escrow/single-release/dispute-escrow':
        return call('dispute_escrow', body.signer, [ScVal.address(body.signer)]);
      case '/escrow/single-release/resolve-dispute': {
        const entries = (body.distributions as { address: string; amount: number }[]).map(
          ({ address, amount }) => new xdr.ScMapEntry({ key: ScVal.address(address), val: ScVal.i128(units(amount)) }),
        );
        return call('resolve_dispute', body.disputeResolver, [
          ScVal.address(body.disputeResolver),
          ScVal.address(FEE_ACCOUNT),
          xdr.ScVal.scvMap(entries),
        ]);
      }
      default:
        throw new Error(`no fake for ${path}`);
    }
  }

  envelope(call: { contract: string; fn: string; args: xdr.ScVal[]; transfer?: xdr.ScVal[] }, source: string): string {
    this.tamper?.(call);
    const invocation = (contract: string, functionName: string, args: xdr.ScVal[], subInvocations: xdr.SorobanAuthorizedInvocation[]) =>
      new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
          new xdr.InvokeContractArgs({ contractAddress: new Address(contract).toScAddress(), functionName, args }),
        ),
        subInvocations,
      });
    const subs = call.transfer ? [invocation(this.token, 'transfer', call.transfer, [])] : [];
    const auth = [
      new xdr.SorobanAuthorizationEntry({
        credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
        rootInvocation: invocation(call.contract, call.fn, call.args, subs),
      }),
    ];
    return new TransactionBuilder(new Account(source, String(this.next++)), { fee: '100000', networkPassphrase: this.passphrase })
      .addOperation(Operation.invokeContractFunction({ contract: call.contract, function: call.fn, args: call.args, auth }))
      .setTimeout(300)
      .build()
      .toXDR();
  }

  private invocation(tx: Transaction): { contract: string; fn: string; args: Args } {
    const { func } = tx.operations[0] as Operation.InvokeHostFunction;
    if (func.type !== 'hostFunctionTypeInvokeContract') throw new Error('not a contract call');
    const { invokeContract } = func;
    return {
      contract: Address.fromScAddress(invokeContract.contractAddress).toString(),
      fn: String(invokeContract.functionName),
      args: invokeContract.args.map((arg) => scValToNative(arg)),
    };
  }

  private simulate(tx: Transaction): unknown {
    const { contract, fn, args } = this.invocation(tx);
    if (contract === this.token && fn === 'balance') {
      const address = String(args[0]);
      const balance = this.contracts.has(address) ? this.contracts.get(address)!.balance : this.balances.get(address);
      if (balance === null || balance === undefined) return { error: 'HostError: Error(Contract, #13) trustline entry is missing' };
      return { result: { retval: ScVal.i128(balance) } };
    }
    const found = this.contracts.get(contract);
    if (fn === 'get_escrow' && found) return { result: { retval: escrowScVal(found.escrow) } };
    return { error: `HostError: no fake for ${contract} ${fn}` };
  }

  /** Apply a signed transaction, as the network would. */
  private send(signedXdr: string): Response {
    const tx = TransactionBuilder.fromXDR(signedXdr, this.passphrase) as Transaction;
    const hash = Buffer.from(tx.hash()).toString('hex');
    const { contract, fn, args } = this.invocation(tx);
    if (this.down.has(fn)) return json({ message: `${fn} is down` }, 500);
    const signature = tx.signatures[0];
    if (!signature || !Keypair.fromPublicKey(tx.source).verify(tx.hash(), signature.signature as never)) {
      return json({ message: 'tx_bad_auth' }, 400);
    }
    try {
      const returnValue = this.apply(contract, fn, args, tx);
      this.results.set(hash, { status: 'SUCCESS', returnValue });
      this.sent.push(`${fn}:${tx.source}`);
      return json({ status: 'SUCCESS' });
    } catch (error) {
      return json({ message: (error as Error).message }, 400);
    }
  }

  /** The same change a client could make without Brújula, straight on the contract. */
  disputeDirectly(contractId: string): void {
    this.contracts.get(contractId)!.escrow.flags.disputed = true;
  }

  private apply(contract: string, fn: string, args: Args, tx: Transaction): xdr.ScVal | undefined {
    if (fn === 'tw_new_single_release_escrow') {
      const id = StrKey.encodeContract(Buffer.from(tx.hash()));
      const escrow = (args[4] as EscrowRecord[])[0]!;
      this.contracts.set(id, { escrow: structuredClone(escrow), balance: 0n });
      return ScVal.vec([ScVal.address(id), escrowScVal(escrow)]);
    }
    const found = this.contracts.get(contract);
    if (!found) throw new Error('Escrow not found');
    const { escrow } = found;
    const { flags, roles } = escrow;
    const milestone = escrow.milestones[0]!;
    const must = (ok: boolean, message: string) => {
      if (!ok) throw new Error(message);
    };
    const pay = (address: string, amount: bigint) => this.balances.set(address, (this.balances.get(address) ?? 0n) + amount);
    switch (fn) {
      case 'fund_escrow': {
        const amount = args[2] as bigint;
        must((this.balances.get(tx.source) ?? 0n) >= amount, 'The signer has insufficient funds');
        pay(tx.source, -amount);
        found.balance += amount;
        return undefined;
      }
      case 'change_milestone_status':
        must(tx.source === roles.service_provider && !flags.released && !flags.resolved, 'Only the service provider can change milestone status');
        milestone.status = String(args[1]);
        milestone.evidence = String(args[2]);
        return undefined;
      case 'approve_milestone':
        must(tx.source === roles.approver && !milestone.approved, 'Only the approver can change milestone flag');
        milestone.approved = true;
        return undefined;
      case 'release_funds':
        must(tx.source === roles.release_signer && milestone.approved && !flags.disputed && !flags.resolved, 'The escrow must be completed');
        flags.released = true;
        pay(roles.receiver, net(escrow.amount));
        found.balance -= escrow.amount;
        return undefined;
      case 'dispute_escrow':
        must(!flags.disputed && !flags.resolved && tx.source !== roles.dispute_resolver, 'Escrow already in dispute');
        flags.disputed = true;
        return undefined;
      case 'resolve_dispute': {
        const split = Object.entries(args[2] as Record<string, bigint>);
        const total = split.reduce((sum, [, amount]) => sum + amount, 0n);
        must(tx.source === roles.dispute_resolver && flags.disputed, 'Escrow not in dispute');
        must(total === found.balance, 'The sum of distributions must equal the current escrow balance');
        for (const [address, amount] of split) pay(address, net(amount));
        found.balance = 0n;
        flags.resolved = true;
        flags.disputed = false;
        return undefined;
      }
      default:
        throw new Error(`no fake for ${fn}`);
    }
  }
}

/** What reaches an account after Trustless Work's 0.3 %. */
export const net = (amount: bigint): bigint => amount - (amount * 30n) / 10_000n;
