// Port of agent/tests/test_identity_8004.py.
import { Address, Networks, xdr } from '@stellar/stellar-sdk';
import { describe, expect, it, vi } from 'vitest';
import { ValueError } from '@/marketplace/common/py';
import {
  DEFAULT_TESTNET_REGISTRY,
  ENV_REGISTRY,
  Identity8004,
  IdentityNotConfigured,
  registryContract,
} from '@/marketplace/stellar/identity';
import { fakeChain, invokedCall, restoreAfterEach, simSuccess } from '@test/marketplace/stellar/helpers';

/**
 * Where an agent gets paid, read from a registry we do not control.
 *
 * A local value must never be presented as an on-chain one, and a registry
 * that cannot be reached must not silently become one. The registry is
 * doubled here.
 */
const AGENT_WALLET = 'GDEEV6O53VSZDKCLSOE2IVK3B4YRYVVLIVVY4434DNPCT56IJVM57KDA';
const LOCAL_FALLBACK = 'GCB7WHXIIFPGOX36FLV53Z7BF35TFCKZKZFPLL6BKUDWCD2VS2T2PF7Y';

function identity() {
  const { chain, settings } = fakeChain();
  return { chain, idn: new Identity8004(chain, settings) };
}

restoreAfterEach();

describe('registry configuration', () => {
  it('has a default on testnet', () => {
    vi.stubEnv(ENV_REGISTRY, undefined);
    expect(registryContract(Networks.TESTNET)).toBe(DEFAULT_TESTNET_REGISTRY);
  });

  it('refuses to guess outside testnet', () => {
    // The mainnet registry is a different contract.
    vi.stubEnv(ENV_REGISTRY, undefined);
    expect(() => registryContract(Networks.PUBLIC)).toThrow(IdentityNotConfigured);
  });

  it('lets the environment win over the default', () => {
    vi.stubEnv(ENV_REGISTRY, 'CSOMEWHEREELSE');
    expect(registryContract(Networks.TESTNET)).toBe('CSOMEWHEREELSE');
  });

  it('lets an explicit argument win over both', () => {
    vi.stubEnv(ENV_REGISTRY, 'CFROMENV');
    expect(registryContract(Networks.TESTNET, 'CEXPLICIT')).toBe('CEXPLICIT');
  });
});

describe('payment address provenance', () => {
  // resolvePaymentAddress returns [address, source]; "the chain says so" and
  // "we say so" are different claims.

  it('uses a linked wallet and labels it as on-chain', async () => {
    const { idn } = identity();
    vi.spyOn(idn, 'getAgentWallet').mockResolvedValue(AGENT_WALLET);
    const [addr, source] = await idn.resolvePaymentAddress(100, LOCAL_FALLBACK);
    expect(addr).toBe(AGENT_WALLET);
    expect(source).toBe('8004');
  });

  it('falls back without an agent id and says so', async () => {
    const { idn } = identity();
    const [addr, source] = await idn.resolvePaymentAddress(null, LOCAL_FALLBACK);
    expect(addr).toBe(LOCAL_FALLBACK);
    expect(source).toBe('local');
  });

  it('falls back for an unregistered id and says so', async () => {
    const { idn } = identity();
    vi.spyOn(idn, 'getAgentWallet').mockResolvedValue(null);
    const [addr, source] = await idn.resolvePaymentAddress(999999, LOCAL_FALLBACK);
    expect(addr).toBe(LOCAL_FALLBACK);
    expect(source).toBe('local');
  });

  it('falls back for an unreachable registry and says so', async () => {
    const { idn } = identity();
    const boom = Object.assign(new Error('soroban-testnet.stellar.org unreachable'), { name: 'ConnectionError' });
    vi.spyOn(idn, 'getAgentWallet').mockRejectedValue(boom);
    const [addr, source] = await idn.resolvePaymentAddress(100, LOCAL_FALLBACK);
    expect(addr).toBe(LOCAL_FALLBACK);
    expect(source).toBe('local');
  });

  it('never labels the fallback as on-chain', async () => {
    const { idn } = identity();
    for (const wallet of [null, '']) {
      vi.spyOn(idn, 'getAgentWallet').mockResolvedValue(wallet);
      const [, source] = await idn.resolvePaymentAddress(100, LOCAL_FALLBACK);
      expect(source).toBe('local');
    }
  });
});

describe('reads need no signer', () => {
  // Python inspected the read functions' signatures for a `kp` / `keypair`
  // parameter. The TS equivalent checks the behaviour that property protects:
  // each read resolves from a simulation alone, with no account loaded and
  // nothing signed or sent.
  const answers: Record<string, xdr.ScVal> = {
    get_agent_wallet: new Address(AGENT_WALLET).toScVal(),
    agent_exists: xdr.ScVal.scvBool(true),
    find_owner: new Address(AGENT_WALLET).toScVal(),
    agent_uri: xdr.ScVal.scvString('https://agent.example/100'),
  };
  const reads: [string, string, (idn: Identity8004) => Promise<unknown>, unknown][] = [
    ['getAgentWallet', 'get_agent_wallet', (idn) => idn.getAgentWallet(100), AGENT_WALLET],
    ['agentExists', 'agent_exists', (idn) => idn.agentExists(100), true],
    ['findOwner', 'find_owner', (idn) => idn.findOwner(100), AGENT_WALLET],
    ['agentUri', 'agent_uri', (idn) => idn.agentUri(100), 'https://agent.example/100'],
  ];

  it.each(reads)('%s takes no keypair', async (name, fn, read, expected) => {
    const { chain, idn } = identity();
    chain.rpcStub.simulateTransaction.mockResolvedValue(simSuccess(answers[fn]));

    expect(await read(idn)).toEqual(expected);

    expect(chain.rpcStub.simulateTransaction).toHaveBeenCalledOnce();
    const tx = chain.rpcStub.simulateTransaction.mock.calls[0]![0];
    expect(invokedCall(tx).fn).toBe(fn);
    expect(tx.signatures, `${name} signed something; reads must not`).toEqual([]);
    expect(chain.rpcStub.getAccount, `${name} loaded an account; reads must not`).not.toHaveBeenCalled();
    expect(chain.rpcStub.sendTransaction, `${name} submitted something; reads must not`).not.toHaveBeenCalled();
  });

  it('writes refuse without one', async () => {
    const { idn } = identity();
    const call = idn.invokeWrite(null, 'set_agent_wallet', []);
    await expect(call).rejects.toThrow(ValueError);
    await expect(call).rejects.toThrow(/needs a keypair/);
  });
});
