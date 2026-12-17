// Port of agent/tests/test_stellar_config.py.
import { Networks } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import { ValueError } from '@/marketplace/common/py';
import { loadStellarSettings } from '@/marketplace/config/settings';

/**
 * Python reloaded `research_agent.stellar_config` under env overrides because
 * the module read the environment at import. The TS settings take the env as
 * an argument, so each case passes its overrides directly (undefined = unset)
 * on an otherwise empty environment.
 */
function loadConfig(env: Record<string, string | undefined> = {}) {
  return loadStellarSettings(env);
}

describe('defaults', () => {
  // No env vars must resolve to testnet.
  it('is testnet', () => {
    const cfg = loadConfig({ STELLAR_NETWORK: undefined, STELLAR_HORIZON_URL: undefined, STELLAR_RPC_URL: undefined });
    expect(cfg.network).toBe('testnet');
  });

  it('uses the testnet passphrase', () => {
    const cfg = loadConfig({ STELLAR_NETWORK: undefined });
    expect(cfg.passphrase).toBe(Networks.TESTNET);
  });

  it('uses the testnet horizon url', () => {
    const cfg = loadConfig({ STELLAR_NETWORK: undefined, STELLAR_HORIZON_URL: undefined });
    expect(cfg.horizonUrl).toContain('horizon-testnet');
  });

  it('uses the testnet rpc url', () => {
    const cfg = loadConfig({ STELLAR_NETWORK: undefined, STELLAR_RPC_URL: undefined });
    expect(cfg.rpcUrl).toContain('soroban-testnet');
  });

  it('has friendbot on testnet', () => {
    const cfg = loadConfig({ STELLAR_NETWORK: undefined });
    expect(cfg.friendbotUrl).not.toBeNull();
    expect(cfg.friendbotUrl).toContain('friendbot');
  });
});

describe('public', () => {
  // STELLAR_NETWORK=public must resolve to mainnet endpoints.
  it('is public', () => {
    const cfg = loadConfig({ STELLAR_NETWORK: 'public' });
    expect(cfg.network).toBe('public');
  });

  it('uses the public passphrase', () => {
    const cfg = loadConfig({ STELLAR_NETWORK: 'public' });
    expect(cfg.passphrase).toBe(Networks.PUBLIC);
  });

  it('uses the public horizon url', () => {
    const cfg = loadConfig({ STELLAR_NETWORK: 'public', STELLAR_HORIZON_URL: undefined });
    expect(cfg.horizonUrl).not.toContain('horizon-testnet');
    expect(cfg.horizonUrl).toContain('horizon');
  });

  it('uses the public rpc url', () => {
    const cfg = loadConfig({ STELLAR_NETWORK: 'public', STELLAR_RPC_URL: undefined });
    expect(cfg.rpcUrl).not.toContain('soroban-testnet');
  });

  it('has no friendbot', () => {
    const cfg = loadConfig({ STELLAR_NETWORK: 'public' });
    expect(cfg.friendbotUrl).toBeNull();
  });
});

describe('custom urls', () => {
  it('takes a custom horizon url', () => {
    const cfg = loadConfig({ STELLAR_HORIZON_URL: 'https://my-horizon.example.com' });
    expect(cfg.horizonUrl).toBe('https://my-horizon.example.com');
  });

  it('takes a custom rpc url', () => {
    const cfg = loadConfig({ STELLAR_RPC_URL: 'https://my-rpc.example.com' });
    expect(cfg.rpcUrl).toBe('https://my-rpc.example.com');
  });

  it('lets a custom url beat the network default', () => {
    const cfg = loadConfig({ STELLAR_NETWORK: 'public', STELLAR_HORIZON_URL: 'https://custom.example.com' });
    expect(cfg.horizonUrl).toBe('https://custom.example.com');
  });
});

describe('invalid', () => {
  it('raises for an unknown network', () => {
    expect(() => loadConfig({ STELLAR_NETWORK: 'garbage' })).toThrow(/Unknown STELLAR_NETWORK/);
  });

  it('raises a ValueError for an unknown network', () => {
    expect(() => loadConfig({ STELLAR_NETWORK: 'garbage' })).toThrow(ValueError);
  });
});
