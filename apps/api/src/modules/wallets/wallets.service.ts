import { Inject, Injectable, Logger } from '@nestjs/common';
import { AccessService, type Person } from '@brujula/code-review';
import { ApiError, type Page, type PageWindow, pageOf } from '@brujula/http';
import { Asset, Operation, rpc, TransactionBuilder } from '@stellar/stellar-sdk';
import { WalletAccess } from '@/access/wallet-access';
import { errorMessage, nowSeconds } from '@/marketplace/common/py';
import { formatUsdc } from '@/marketplace/common/usdc';
import { MARKETPLACE_SETTINGS, type MarketplaceSettings } from '@/marketplace/config/settings';
import { StellarChain } from '@/marketplace/stellar/chain';
import { StellarAccounts } from '@/marketplace/stellar/identity';
import { Orchestrator } from '@/marketplace/stellar/orchestrator';
import { buildInvokeTx, ScVal, signAndSend, simulationError, tokenBalance } from '@/marketplace/stellar/soroban';
import { TaskStore } from '@/marketplace/store/task-store';
import type { Funding, LinkedWallet, Preparation, WalletState } from '@/modules/wallets/wallets.interfaces';

const TEST_USDC = 1_000n * 10_000_000n;

@Injectable()
export class WalletsService {
  private readonly logger = new Logger('Wallets');

  constructor(
    private readonly access: AccessService,
    private readonly sessions: WalletAccess,
    private readonly chain: StellarChain,
    private readonly accounts: StellarAccounts,
    private readonly orchestrator: Orchestrator,
    private readonly store: TaskStore,
    @Inject(MARKETPLACE_SETTINGS) private readonly settings: MarketplaceSettings,
  ) {}

  async list({ user }: Person, window: PageWindow): Promise<Page<LinkedWallet>> {
    const wallets = await this.access.wallets(user.id);
    const items = wallets.slice(window.offset, window.offset + window.limit).map(linkedWallet);
    return pageOf(items, wallets.length, window);
  }

  async link({ user }: Person, wallet: string, walletToken: string): Promise<LinkedWallet> {
    if (this.sessions.walletOf(walletToken) !== wallet) throw new ApiError('wallet_mismatch');
    await this.access.linkWallet(user.id, wallet);
    return { wallet, linked_at: Math.trunc(nowSeconds()) };
  }

  async unlink({ user }: Person, wallet: string): Promise<void> {
    if (!(await this.access.unlinkWallet(user.id, wallet))) throw new ApiError('not_found');
  }

  async state(signedIn: string, wallet: string): Promise<WalletState> {
    if (signedIn !== wallet) throw new ApiError('wallet_mismatch');
    const [approved, balance] = await Promise.all([this.access.walletApproved(wallet), this.balance(wallet)]);
    return this.stateWith(wallet, approved, balance);
  }

  async fund(wallet: string): Promise<Funding> {
    if (!this.settings.stellar.friendbotUrl) throw new ApiError('funding_unavailable');
    const funded = await this.accounts.fundTestnet(wallet).catch((cause: unknown) => {
      throw new ApiError('funding_failed', { cause });
    });
    if (!funded) throw new ApiError('funding_failed');
    return { wallet, funded: true };
  }

  async prepare(signedIn: string, wallet: string): Promise<Preparation> {
    if (this.settings.stellar.network === 'public') throw new ApiError('test_usdc_unavailable');
    const state = await this.state(signedIn, wallet);
    if (!state.has_trustline) return { ...state, trustline_xdr: await this.trustline(wallet), mint_tx: null };
    if (state.usdc_balance !== '0') return { ...state, trustline_xdr: null, mint_tx: null };
    const mintTx = await this.mint(wallet);
    return { ...state, usdc_balance: formatUsdc(TEST_USDC), trustline_xdr: null, mint_tx: mintTx };
  }

  private stateWith(wallet: string, approved: boolean, balance: bigint | null): WalletState {
    return {
      wallet,
      approved,
      has_trustline: balance !== null,
      usdc_balance: formatUsdc(balance ?? 0n),
      usdc_contract: this.usdc,
    };
  }

  private get usdc(): string {
    const { usdcAddress } = this.settings.x402;
    if (!usdcAddress) throw new ApiError('not_configured');
    return usdcAddress;
  }

  private balance(wallet: string): Promise<bigint | null> {
    return tokenBalance(this.chain.rpc(), this.settings.stellar.passphrase, this.usdc, wallet);
  }

  /** The test USDC is issued by the orchestrator, which is also who mints it. */
  private issuer() {
    const key = this.orchestrator.keypair();
    if (!key) throw new ApiError('not_configured');
    return key;
  }

  private async trustline(wallet: string): Promise<string> {
    const asset = new Asset('USDC', this.issuer().publicKey());
    const account = await this.chain
      .horizon()
      .loadAccount(wallet)
      .catch((cause: unknown) => {
        throw new ApiError((cause as { response?: { status?: number } }).response?.status === 404 ? 'account_not_found' : 'funding_failed', { cause });
      });
    return new TransactionBuilder(account, { fee: '100', networkPassphrase: this.settings.stellar.passphrase })
      .addOperation(Operation.changeTrust({ asset }))
      .setTimeout(300)
      .build()
      .toXDR();
  }

  private async mint(wallet: string): Promise<string> {
    const last = (await this.store.lastMintAt(wallet)) ?? 0;
    const wait = Math.ceil(last + this.settings.prepareWalletMintCooldownSeconds - nowSeconds());
    if (wait > 0) throw new ApiError('mint_cooldown', { retryAfter: wait });
    const sent = await this.sendMint(wallet).catch((error: unknown) => ({ hash: null, status: 'FAILED', error: errorMessage(error) }));
    if (sent.hash && sent.status === 'SUCCESS') {
      await this.store.recordMint(wallet);
      return sent.hash;
    }
    this.logger.error(`Could not mint test USDC for ${wallet}: ${sent.status} ${sent.error ?? ''}`);
    throw new ApiError('funding_failed', { data: { hash: sent.hash } });
  }

  private async sendMint(wallet: string) {
    const issuer = this.issuer();
    const server = this.chain.rpc();
    const tx = buildInvokeTx({
      source: await server.getAccount(issuer.publicKey()),
      passphrase: this.settings.stellar.passphrase,
      contractId: this.usdc,
      fn: 'mint',
      params: [ScVal.address(wallet), ScVal.i128(TEST_USDC)],
      baseFee: 100,
      timeout: 30,
    });
    const simulation = await server.simulateTransaction(tx);
    const refused = simulationError(simulation);
    if (refused) return { hash: null, status: 'FAILED', error: refused };
    return signAndSend(server, rpc.assembleTransaction(tx, simulation).build(), issuer);
  }
}

const linkedWallet = ({ wallet, linkedAt }: { wallet: string; linkedAt: Date }): LinkedWallet => ({
  wallet,
  linked_at: Math.trunc(linkedAt.getTime() / 1000),
});
