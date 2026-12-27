import { doc, identifier, text } from '@brujula/http';
import { StrKey } from '@stellar/stellar-sdk';
import { z } from 'zod';
import type { Check } from '@/marketplace/stellar/evidence';

export const WALLET_EXAMPLE = 'GA4MSFIESBX3LU7Q23VFE2X25532KX3M2OIREOJDYCHTI6KAMT75NMAZ';
export const CONTRACT_EXAMPLE = 'CD5ZLEYLQPOOXR54HMGADBFY3PZ7PR3OVBVRBPWUVSX4KEBOTTAKDYEO';

export const HASH_EXAMPLE = '5c7e1f0b2a9d4c6e8f1032547698badc5c7e1f0b2a9d4c6e8f1032547698badc';
export const HANDLE_EXAMPLE = 'research-agent';

const isAccount = (value: string) => StrKey.isValidEd25519PublicKey(value);
const isAddress = (value: string) => isAccount(value) || StrKey.isValidContract(value);

/** The pattern is what the documentation can say; the check also reads the checksum, so a typo is caught here. */
function stellar(pattern: RegExp, valid: (value: string) => boolean, description: string) {
  return z.string().trim().regex(pattern).refine(valid, 'This is not a Stellar address').meta({ description, example: WALLET_EXAMPLE });
}

/** A Stellar account that signs with its own key. */
export const wallet = (description: string) => stellar(/^G[A-Z2-7]{55}$/, isAccount, description);

/** An account or a contract. */
export const address = (description: string) => stellar(/^[GC][A-Z2-7]{55}$/, isAddress, `${description} An account (\`G…\`) or a contract (\`C…\`).`);

export const contractId = (description: string) => doc(z.string(), description, CONTRACT_EXAMPLE);

export const handle = (description = 'The name of the agent.') => identifier(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, description, HANDLE_EXAMPLE);

export const sha256 = (description: string) => identifier(/^[0-9a-f]{64}$/, description, HASH_EXAMPLE);

export const transactionHash = (description: string) => doc(z.string(), description, HASH_EXAMPLE);

/** What has to be paid, more than zero. */
export const amount = (description: string, example = '1.5') =>
  identifier(/^(?!0+(\.0+)?$)\d{1,12}(\.\d{1,7})?$/, `${description} In USDC, with up to 7 decimals.`, example);

export const amountOrZero = (description: string, example = '0.5') =>
  identifier(/^\d{1,12}(\.\d{1,7})?$/, `${description} In USDC, with up to 7 decimals; \`0\` is possible.`, example);

/** An amount in an answer. */
export const usdc = (description: string, example = '1.5') => doc(z.string(), `${description} In USDC.`, example);

export const signedXdr = z
  .string()
  .trim()
  .min(1)
  .max(100_000)
  .meta({ description: 'The transaction, signed by the wallet: base64 of its envelope.', example: 'AAAAAgAAAADg3G3hclysZlFitS+s5zWyiiJD5B0STWy5LXCj6i5yxQ…' });

export const task = (max = 20_000) => text('The job, in plain words.', 'Compare the fees of three Stellar wallets', max);

export const taskId = identifier(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, 'The id of the task.', 'task-3f9c1b2a7d45');

/** One automatic check of a deliverable. */
export const CheckSchema = z
  .object({
    name: doc(z.string(), 'What was checked.', 'delivered_something'),
    passed: doc(z.boolean(), 'Whether it passed.'),
    detail: doc(z.string(), 'What was found.', '412 words'),
  })
  .meta({ id: 'DeliveryCheck' }) satisfies z.ZodType<Check>;

export const SignedBody = z.strictObject({ signed_xdr: signedXdr });
