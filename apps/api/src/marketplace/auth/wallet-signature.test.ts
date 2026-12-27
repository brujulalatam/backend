import { createHash } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import { SEP53_PREFIX, sep53Digest, verifyWalletSignature } from '@/marketplace/auth/wallet-signature';

const sep53Sign = (keypair: Keypair, message: string) => Buffer.from(keypair.sign(sep53Digest(message)));

describe('wallet signature verification (SEP-53, not raw bytes)', () => {
  it('accepts a valid SEP-53 signature', () => {
    const kp = Keypair.random();
    const challenge = 'test-challenge-123';
    const signature = sep53Sign(kp, challenge).toString('hex');
    expect(verifyWalletSignature(kp.publicKey(), challenge, signature)).toBe(true);
  });

  it('accepts a base64 signature', () => {
    // SEP-43 does not pin an encoding for signMessage and wallets differ.
    const kp = Keypair.random();
    const challenge = 'test-challenge-b64';
    const signature = sep53Sign(kp, challenge).toString('base64');
    expect(verifyWalletSignature(kp.publicKey(), challenge, signature)).toBe(true);
  });

  it('rejects a raw signature over the challenge', () => {
    // No domain separation: exactly what SEP-53 exists to prevent.
    const kp = Keypair.random();
    const challenge = 'test-challenge-raw';
    const unframed = Buffer.from(kp.sign(Buffer.from(challenge))).toString('hex');
    expect(verifyWalletSignature(kp.publicKey(), challenge, unframed)).toBe(false);
  });

  it('rejects the wrong key', () => {
    const kp = Keypair.random();
    const wrong = Keypair.random();
    const challenge = 'test-challenge-456';
    const signature = sep53Sign(kp, challenge).toString('hex');
    expect(verifyWalletSignature(wrong.publicKey(), challenge, signature)).toBe(false);
  });

  it('rejects a signature made for another challenge', () => {
    const kp = Keypair.random();
    const signature = sep53Sign(kp, 'challenge-one').toString('hex');
    expect(verifyWalletSignature(kp.publicKey(), 'challenge-two', signature)).toBe(false);
  });

  it('rejects a tampered signature', () => {
    const kp = Keypair.random();
    expect(verifyWalletSignature(kp.publicKey(), 'test-challenge-789', 'deadbeef'.repeat(16))).toBe(false);
  });

  it('rejects an empty challenge', () => {
    const kp = Keypair.random();
    expect(verifyWalletSignature(kp.publicKey(), '', 'aabb')).toBe(false);
  });

  it('returns false on malformed inputs rather than throwing', () => {
    const kp = Keypair.random();
    const good = sep53Sign(kp, 'c').toString('hex');
    expect(verifyWalletSignature('not-a-key', 'c', good)).toBe(false);
    expect(verifyWalletSignature(kp.publicKey(), 'c', 'zz zz')).toBe(false);
    expect(verifyWalletSignature(kp.publicKey(), 'c', 'aabb')).toBe(false); // too short
    expect(verifyWalletSignature('', 'c', good)).toBe(false);
  });
});

describe('SEP-53 digest', () => {
  it('uses the prefix the spec fixes', () => {
    expect(SEP53_PREFIX.equals(Buffer.from('Stellar Signed Message:\n'))).toBe(true);
  });

  it('matches the spec construction', () => {
    const expected = createHash('sha256')
      .update(Buffer.concat([SEP53_PREFIX, Buffer.from('hello')]))
      .digest();
    expect(sep53Digest('hello').equals(expected)).toBe(true);
    expect(sep53Digest(Buffer.from('hello')).equals(expected)).toBe(true);
    expect(expected.length).toBe(32);
  });
});
