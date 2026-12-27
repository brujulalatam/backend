import { Keypair, Networks } from '@stellar/stellar-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadEscrowV2Settings, loadMarketplaceSettings, loadStellarSettings, loadX402Settings } from '@/marketplace/config/settings';
import { Orchestrator } from '@/marketplace/stellar/orchestrator';
import { BASE_ENV } from '@test/support/app';

describe('the network', () => {
  it('is testnet unless told otherwise', () => {
    expect(loadStellarSettings({})).toMatchObject({
      network: 'testnet',
      passphrase: Networks.TESTNET,
      horizonUrl: expect.stringContaining('horizon-testnet'),
      rpcUrl: expect.stringContaining('soroban-testnet'),
      friendbotUrl: expect.stringContaining('friendbot'),
    });
  });

  it('can be the public one, which gives no money away', () => {
    const settings = loadStellarSettings({ STELLAR_NETWORK: 'public' });
    expect(settings).toMatchObject({ network: 'public', passphrase: Networks.PUBLIC, friendbotUrl: null });
    expect(settings.horizonUrl + settings.rpcUrl).not.toContain('testnet');
  });

  it('is read from the nodes it is given', () => {
    const urls = { STELLAR_HORIZON_URL: 'https://my-horizon.example.com', STELLAR_RPC_URL: 'https://my-rpc.example.com' };
    expect(loadStellarSettings({ STELLAR_NETWORK: 'public', ...urls })).toMatchObject({ horizonUrl: urls.STELLAR_HORIZON_URL, rpcUrl: urls.STELLAR_RPC_URL });
  });

  it('has to be one we know', () => {
    expect(() => loadStellarSettings({ STELLAR_NETWORK: 'garbage' })).toThrow(/Unknown STELLAR_NETWORK/);
  });
});

describe('the x402 payments', () => {
  const load = (env: Record<string, string>) => loadX402Settings(loadStellarSettings(env), env);

  it('are on testnet unless told otherwise', () => {
    expect(load({})).toMatchObject({ network: 'stellar:testnet', isMainnet: false });
  });

  it('do not start on mainnet without asking for it, nor in this release', () => {
    const env = { STELLAR_NETWORK: 'public', X402_ENABLED: 'true', X402_USDC_ADDRESS: `C${'A'.repeat(55)}`, X402_ESCROW_CONTRACT: `C${'B'.repeat(55)}` };
    expect(() => load({ ...env, X402_ALLOW_MAINNET: 'false' })).toThrow(/X402_ALLOW_MAINNET/);
    expect(() => loadMarketplaceSettings({ ...BASE_ENV, STELLAR_NETWORK: 'public', X402_NETWORK: 'stellar:mainnet', X402_ALLOW_MAINNET: 'true' })).toThrow(/MAINNET is disabled/);
  });

  it('do not start on another network than the rest', () => {
    // Reading testnet while asking for mainnet money is how a test payment passes for a real one.
    expect(() => load({ STELLAR_NETWORK: 'testnet', X402_NETWORK: 'stellar:mainnet', X402_ENABLED: 'true' })).toThrow(/contradicts/);
  });
});

describe('the escrows', () => {
  const stellar = loadStellarSettings({ ...BASE_ENV });

  it('use the contracts on testnet, and the old settlement is off', () => {
    expect(loadEscrowV2Settings(stellar, {})).toMatchObject({
      escrowContractId: expect.stringMatching(/^C[A-Z2-7]{55}$/),
      registryContractId: expect.stringMatching(/^C[A-Z2-7]{55}$/),
      legacyOrchestratorSettlement: false,
    });
  });

  it('take only origins as the sites to sign in from', () => {
    expect(loadEscrowV2Settings(stellar, { AUTH_AUDIENCES: 'https://a.test, https://b.test/' }).authAudiences).toEqual(['https://a.test', 'https://b.test']);
    expect(() => loadEscrowV2Settings(stellar, { AUTH_AUDIENCES: 'https://a.test/login' })).toThrow(/not an origin/);
  });
});

describe('the key that settles', () => {
  afterEach(() => void vi.unstubAllEnvs());

  it('is handed out only while the old settlement is on', () => {
    vi.stubEnv('ORCHESTRATOR_SECRET_KEY', Keypair.random().secret());
    const orchestrator = (on: string) => new Orchestrator(loadMarketplaceSettings({ ...BASE_ENV, LEGACY_ORCHESTRATOR_SETTLEMENT: on }));
    expect(orchestrator('false').keypair()).not.toBeNull();
    expect(orchestrator('false').settlementKeypair()).toBeNull();
    expect(orchestrator('true').settlementKeypair()).not.toBeNull();
  });
});
