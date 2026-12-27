import { Account, Keypair, nativeToScVal, Networks, Operation, TransactionBuilder } from '@stellar/stellar-sdk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApi, type Harness } from '@test/support/app';
import { skipWaits } from '@test/support/time';

const HASH = 'a'.repeat(64);

describe('transactions', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await createApi();
  });
  afterEach(() => h.close());

  function call(contract: string, signer: Keypair | null = Keypair.random(), networkPassphrase: string = Networks.TESTNET): string {
    const source = signer ?? Keypair.random();
    const tx = new TransactionBuilder(new Account(source.publicKey(), '7'), { fee: '1000', networkPassphrase })
      .addOperation(Operation.invokeContractFunction({ contract, function: 'approve', args: [nativeToScVal('t')] }))
      .setTimeout(60)
      .build();
    if (signer) tx.sign(signer);
    return tx.toXDR();
  }
  const send = (signed_xdr: string) => h.call('POST /transactions', { body: { signed_xdr } });

  it('sends a signed call to the contracts and says what it did', async () => {
    h.chain.rpcStub.sendTransaction.mockResolvedValue({ status: 'PENDING', hash: HASH });
    h.chain.rpcStub.getTransaction.mockResolvedValue({ status: 'SUCCESS' });
    expect(await send(call(h.settings.escrowV2.escrowContractId!))).toMatchObject({
      status: 201,
      data: { hash: HASH, contract: 'escrow', function: 'approve', result: null, tx_url: `https://stellar.expert/explorer/testnet/tx/${HASH}` },
    });
    expect((await send(call(h.settings.escrowV2.registryContractId!))).data.contract).toBe('registry');
  });

  it('sends nothing else', async () => {
    expect(await send(call('CDUQPQI6SCMDBWK4ZKBMJGMGSJHHO5ARKDW45M7GJSEFNC44RUPD2WJQ'))).toMatchObject({ status: 400, code: 'unknown_transaction' });
    expect((await send('AAAA')).code).toBe('unknown_transaction');
    expect((await send(call(h.settings.escrowV2.escrowContractId!, null))).code).toBe('not_signed');
    expect(h.chain.rpcStub.sendTransaction).not.toHaveBeenCalled();
  });

  it('says why one did not go through', async () => {
    skipWaits();
    const signed = call(h.settings.escrowV2.escrowContractId!);
    h.chain.rpcStub.sendTransaction.mockRejectedValue(new Error('the node is down'));
    expect(await send(signed)).toMatchObject({ status: 502, code: 'transaction_not_sent' });
    h.chain.rpcStub.sendTransaction.mockResolvedValue({ status: 'ERROR', hash: HASH });
    expect(await send(signed)).toMatchObject({ status: 502, code: 'transaction_failed', data: { hash: HASH } });
  });
});
