// Port of agent/tests/test_escrow_entry_parsing.py.
import { Address, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import { ESCROW_STATUSES, parseEscrowEntry, STROOPS_PER_UNIT } from '@/marketplace/stellar/escrow';

/**
 * Decoding of the EscrowEntry struct returned by usdc-escrow.get_escrow.
 *
 * These build the ScVal the contract would return and read it back, so they
 * run without a network and without a live escrow on testnet. The shape under
 * test mirrors `EscrowEntry` in contracts/usdc-escrow/src/lib.rs.
 */
const CLIENT = 'GAT6TN4C2ECKUMKZTTRQS65RATLH7W7FG3UYPBQEWTEWL5PET2WR3F6X';
const AGENT = 'GCLSOM36L7OYFZ6LNLDCNDOBXXKKGN7NFD2MST7PMJLCSAZDC7EXDRBO';

/** Serialise an EscrowEntry the way the contract does: a map keyed by field-name symbols, sorted. */
function buildEntryXdr(
  options: { client?: string; agent?: string; amount?: bigint; deadline?: bigint; status?: string } = {},
): string {
  const {
    client = CLIENT,
    agent = AGENT,
    amount = 4_500_000n,
    deadline = 1_792_600_000n,
    status = 'Created',
  } = options;
  const fields: [string, xdr.ScVal][] = [
    ['agent', new Address(agent).toScVal()],
    ['amount', nativeToScVal(amount, { type: 'i128' })],
    ['client', new Address(client).toScVal()],
    ['deadline', xdr.ScVal.scvU64(deadline)],
    // A unit enum variant is a vec holding the variant's symbol (`scval.to_enum(status, None)`).
    ['status', xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(status)])],
  ];
  return xdr.ScVal.scvMap(fields.map(([key, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val }))).toXdr(
    'base64',
  );
}

describe('parseEscrowEntry', () => {
  it('decodes every field', () => {
    const result = parseEscrowEntry('task-1', buildEntryXdr());

    expect(result.task_id).toBe('task-1');
    expect(result.status).toBe('found');
    expect(result.client).toBe(CLIENT);
    expect(result.agent).toBe(AGENT);
    expect(result.amount_stroops).toBe(4_500_000);
    expect(result.deadline).toBe(1_792_600_000);
    expect(result.escrow_status).toBe('Created');
    expect(result).not.toHaveProperty('parse_error');
  });

  it('renders the amount in whole units', () => {
    // 4_500_000 stroops is 0.45 USDC. Reporting stroops to a user interface
    // is how 0.45 turns into "four and a half million" on a dashboard.
    const result = parseEscrowEntry('task-1', buildEntryXdr({ amount: 4_500_000n }));
    expect(result.amount).toBe('0.4500000');
    expect(Number(result.amount) * STROOPS_PER_UNIT).toBe(4_500_000);
  });

  it.each(ESCROW_STATUSES)('decodes the terminal status %s', (status) => {
    const result = parseEscrowEntry('t', buildEntryXdr({ status }));
    expect(result.escrow_status).toBe(status);
  });

  it('keeps the raw xdr', () => {
    // The dashboard shows decoded values; a reviewer checking our work needs
    // the bytes the chain actually returned.
    const raw = buildEntryXdr();
    expect(parseEscrowEntry('t', raw).raw_xdr).toBe(raw);
  });

  it('keeps a large amount intact through the i128', () => {
    // i128 is wider than a JSON number. Anything that silently narrows it
    // would corrupt a balance, so check a value past 2^53.
    // The TS port reports amounts past Number.MAX_SAFE_INTEGER as a decimal
    // string (escrow.ts parseEscrowEntry), where Python returned an int: the
    // value must still be exact.
    const big = 2n ** 60n;
    const result = parseEscrowEntry('t', buildEntryXdr({ amount: big }));
    expect(BigInt(result.amount_stroops as string | number)).toBe(big);
    expect(result.amount_stroops).toBe('1152921504606846976');
  });

  it('reports malformed xdr instead of raising', () => {
    // A caller asking for escrow state should not get an exception because
    // the contract's shape moved underneath it.
    const result = parseEscrowEntry('t', xdr.ScVal.scvString('not a struct').toXdr('base64'));

    expect(result.status).toBe('found');
    expect(result).toHaveProperty('parse_error');
    expect(result).not.toHaveProperty('client');
  });
});
