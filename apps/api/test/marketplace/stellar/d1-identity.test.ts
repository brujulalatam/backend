// Port of agent/tests/test_d1_identity.py (the parts that run without a live network).
import { Keypair, type Transaction } from '@stellar/stellar-sdk';
import { beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_REP_ASSET_ISSUER, StellarAccounts } from '@/marketplace/stellar/identity';
import { json, type FakeChain } from '@test/marketplace/support/app';
import { account, fakeChain } from '@test/marketplace/stellar/helpers';

/**
 * The Python file runs against live testnet: Friendbot funding, manage_data
 * writes and Horizon reads. Here Friendbot and Horizon are faked by a small
 * in-memory ledger that applies the operations our helpers submit, so the
 * write → read round trip (manifest names, base64 values, the REP trustline)
 * is still exercised end to end through our code.
 */
interface LedgerAccount {
  id: string;
  sequence: string;
  balances: Record<string, string>[];
  data: Record<string, string>;
}

class FakeLedger {
  readonly accounts = new Map<string, LedgerAccount>();

  constructor(private readonly chain: FakeChain) {}

  /** Wire Friendbot, Horizon's account endpoint and transaction submission to this ledger. */
  install(friendbotUrl: string, horizonUrl: string): void {
    this.chain.http.on('GET', friendbotUrl, (url) => {
      const addr = new URL(url).searchParams.get('addr') ?? '';
      if (this.accounts.has(addr)) return json({ detail: 'account already funded' }, 400);
      this.accounts.set(addr, {
        id: addr,
        sequence: '1',
        balances: [{ asset_type: 'native', balance: '10000.0000000' }],
        data: {},
      });
      return json({ successful: true });
    });
    this.chain.http.on('GET', `${horizonUrl}/accounts/`, (url) => {
      const id = decodeURIComponent(url.slice(`${horizonUrl}/accounts/`.length));
      const found = this.accounts.get(id);
      return found ? json(found) : json({ status: 404, title: 'Resource Missing' }, 404);
    });
    this.chain.horizonStub.loadAccount.mockImplementation(async (id: string) => {
      const found = this.accounts.get(id);
      if (!found) throw new Error(`Not Found: ${id}`);
      return account(id, found.sequence);
    });
    this.chain.horizonStub.submitTransaction.mockImplementation(async (tx: Transaction) => this.apply(tx));
  }

  private apply(tx: Transaction): { hash: string } {
    const source = this.accounts.get(tx.source);
    if (!source) throw new Error('tx_no_source_account');
    const signer = Keypair.fromPublicKey(tx.source);
    const signed = tx.signatures.some((sig) => signer.verify(tx.hash(), sig.signature));
    if (!signed) throw new Error('tx_bad_auth');
    for (const op of tx.operations) {
      if (op.type === 'manageData') {
        if (op.value === undefined) delete source.data[op.name];
        else source.data[op.name] = Buffer.from(op.value).toString('base64');
      } else if (op.type === 'changeTrust') {
        const line = op.line as { getCode(): string; getIssuer(): string };
        source.balances.push({
          asset_type: 'credit_alphanum4',
          asset_code: line.getCode(),
          asset_issuer: line.getIssuer(),
          balance: '0.0000000',
        });
      } else {
        throw new Error(`op_not_supported: ${op.type}`);
      }
    }
    source.sequence = String(BigInt(source.sequence) + 1n);
    return { hash: Buffer.from(tx.hash()).toString('hex') };
  }
}

function setup() {
  const { chain, settings } = fakeChain();
  const ledger = new FakeLedger(chain);
  ledger.install(settings.stellar.friendbotUrl as string, settings.stellar.horizonUrl);
  return { chain, settings, ledger, accounts: new StellarAccounts(chain, settings) };
}

/** Horizon's account record, as the Python tests read it with `server.accounts().account_id(...)`. */
async function horizonAccount(chain: FakeChain, horizonUrl: string, id: string): Promise<LedgerAccount> {
  const resp = await chain.fetch(`${horizonUrl}/accounts/${id}`);
  return (await resp.json()) as LedgerAccount;
}

describe('keypair generation', () => {
  // generate_agent_keypair() was Keypair.random(); the port calls
  // Keypair.random() inline (routes/agents.controller.ts onboard).
  it('generates a keypair', () => {
    const kp = Keypair.random();
    expect(kp.publicKey().startsWith('G')).toBe(true);
    expect(kp.publicKey()).toHaveLength(56);
    expect(kp.secret().startsWith('S')).toBe(true);
    expect(kp.secret()).toHaveLength(56);
  });

  it('generates different keypairs', () => {
    expect(Keypair.random().publicKey()).not.toBe(Keypair.random().publicKey());
  });

  it('funds on testnet (Friendbot faked)', async () => {
    const { chain, accounts } = setup();
    const kp = Keypair.random();
    expect(await accounts.fundTestnet(kp.publicKey())).toBe(true);
    const call = chain.http.calls.at(-1)!;
    expect(new URL(call.url).searchParams.get('addr')).toBe(kp.publicKey());
  });

  // Skipped: reads the funded balance back from live Horizon; against the fake
  // ledger it would only assert the fake's own seed balance.
  it.skip('shows the funded account on horizon (needs live testnet)', () => {});
});

describe('manage_data manifest and REP trustline (Friendbot + Horizon faked)', () => {
  // Shared like the Python module-scoped `funded_keypair` fixture: the tests
  // build on each other in order.
  let ctx: ReturnType<typeof setup>;
  let kp: Keypair;

  beforeAll(async () => {
    ctx = setup();
    kp = Keypair.random();
    expect(await ctx.accounts.fundTestnet(kp.publicKey()), `Friendbot failed to fund ${kp.publicKey()}`).toBe(true);
  });

  it('sets the capabilities', async () => {
    const txHash = await ctx.accounts.setCapabilityManifest(kp, ['PDF', 'OCR', 'Extraction'], 'HAIKU', 800000);
    expect(txHash).not.toBeNull();
    expect(txHash).toHaveLength(64);
  });

  it('reads the capabilities from horizon', async () => {
    const acct = await horizonAccount(ctx.chain, ctx.settings.stellar.horizonUrl, kp.publicKey());
    const data = acct.data ?? {};

    expect(data).toHaveProperty(['cap:PDF']);
    expect(data).toHaveProperty(['cap:OCR']);
    expect(data).toHaveProperty(['cap:Extraction']);
    expect(data).toHaveProperty('model_tier');
    expect(data).toHaveProperty('rate_stroops');

    // manage_data values are base64-encoded on Horizon.
    expect(Buffer.from(data.model_tier!, 'base64').toString()).toBe('HAIKU');
    expect(Buffer.from(data.rate_stroops!, 'base64').toString()).toBe('800000');
  });

  it('reads the manifest with the helper', async () => {
    const manifest = await ctx.accounts.readCapabilityManifest(kp.publicKey());
    expect(manifest.capabilities).toContain('PDF');
    expect(manifest.capabilities).toContain('OCR');
    expect(manifest.model_tier).toBe('HAIKU');
    expect(manifest.rate_stroops).toBe(800000);
  });

  it('establishes the REP trustline', async () => {
    const txHash = await ctx.accounts.establishRepTrustline(kp);
    expect(txHash).not.toBeNull();
    expect(txHash).toHaveLength(64);
  });

  it('shows the trustline on horizon', async () => {
    const acct = await horizonAccount(ctx.chain, ctx.settings.stellar.horizonUrl, kp.publicKey());
    const nonNative = acct.balances.filter((b) => b.asset_type !== 'native');
    expect(nonNative.length, 'No trustline found after establishRepTrustline').toBeGreaterThanOrEqual(1);
    expect(nonNative[0]).toMatchObject({ asset_code: 'REP', asset_issuer: DEFAULT_REP_ASSET_ISSUER });
  });
});

describe('full onboarding', () => {
  // Skipped: onboard_agent has no library equivalent in the port; onboarding
  // is the SSE route POST /api/onboard (routes/agents.controller.ts),
  // which belongs to the routes suite. The Python test also needs live testnet.
  it.skip('onboards a new agent (route-level in the port; live testnet in Python)', () => {});
});
