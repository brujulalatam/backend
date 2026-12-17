import type { xdr } from '@stellar/stellar-sdk';
import { ValueError } from '@/marketplace/common/py';

/**
 * Readers for decoded `ScVal`s on the stellar-sdk 17 XDR API (tagged
 * classes with a `type` field instead of the old `switch()` / arm methods).
 * Each one throws when the value is not of the expected arm, as the old
 * accessors (and stellar_sdk's) did.
 */
export function scBool(val: xdr.ScVal): boolean {
  if (val.type !== 'scvBool') throw new ValueError(`expected bool, got ${val.type}`);
  return val.b;
}

export function scU32(val: xdr.ScVal): number {
  if (val.type !== 'scvU32') throw new ValueError(`expected u32, got ${val.type}`);
  return val.u32;
}

export function scU64(val: xdr.ScVal): number {
  if (val.type !== 'scvU64') throw new ValueError(`expected u64, got ${val.type}`);
  return Number(val.u64);
}

export function scBytes(val: xdr.ScVal): Buffer {
  if (val.type !== 'scvBytes') throw new ValueError(`expected bytes, got ${val.type}`);
  return Buffer.from(val.bytes.value);
}

/** The raw bytes of an `scvString`. */
export function scString(val: xdr.ScVal): Buffer {
  if (val.type !== 'scvString') throw new ValueError(`expected string, got ${val.type}`);
  return Buffer.from(val.str.bytes);
}

/** A `#[contracttype]` struct (a map keyed by symbols) as name → value. */
export function scStruct(val: xdr.ScVal): Map<string, xdr.ScVal> {
  if (val.type !== 'scvMap') throw new ValueError(`expected a struct, got ${val.type}`);
  const fields = new Map<string, xdr.ScVal>();
  for (const entry of val.map ?? []) {
    const key = entry.key;
    if (key.type !== 'scvSymbol') throw new ValueError('struct keys must be symbols');
    fields.set(key.sym.toString(), entry.val);
  }
  return fields;
}
