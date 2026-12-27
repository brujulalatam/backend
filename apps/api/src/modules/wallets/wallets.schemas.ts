import { doc, pageQuery, text, unixTime } from '@brujula/http';
import { z } from 'zod';
import { contractId, transactionHash, usdc, wallet } from '@/modules/shared/fields';
import type { Funding, LinkedWallet, Preparation, WalletState } from '@/modules/wallets/wallets.interfaces';

export const WalletParams = z.object({ wallet: wallet('The address of the wallet.') });

export const WalletsQuery = pageQuery(100, 50);

export const LinkBody = z.strictObject({
  wallet_token: text('The `token` of the session of that wallet: it proves the wallet is yours.', 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9…', 4_000),
});

export const LinkedWalletSchema = z
  .object({
    wallet: wallet('Its address.'),
    linked_at: unixTime('When it was linked.'),
  })
  .meta({ id: 'LinkedWallet' }) satisfies z.ZodType<LinkedWallet>;

export const WalletStateSchema = z
  .object({
    wallet: wallet('Its address.'),
    approved: doc(z.boolean(), 'Whether the person who linked it was approved, so it may pay agents.'),
    has_trustline: doc(z.boolean(), 'Whether it can hold USDC.'),
    usdc_balance: usdc('What it has. `0` without a trustline.', '12.5'),
    usdc_contract: contractId('The USDC this network uses.'),
  })
  .meta({ id: 'WalletState' }) satisfies z.ZodType<WalletState>;

export const PreparationSchema = WalletStateSchema.extend({
  trustline_xdr: doc(z.string().nullable(), 'The transaction to sign so the wallet can hold USDC, or null when it already can. Send it to Horizon and ask again.', 'AAAAAgAAAADg3G3hclysZlFitS+s5zWyiiJD5B0STWy5LXCj6i5yxQ…'),
  mint_tx: transactionHash('The transaction that gave it test USDC, or null when it did not need any.').nullable(),
}).meta({ id: 'WalletPreparation' }) satisfies z.ZodType<Preparation>;

export const FundingSchema = z
  .object({
    wallet: wallet('The account.'),
    funded: doc(z.literal(true), 'It has XLM now.', true),
  })
  .meta({ id: 'WalletFunding' }) satisfies z.ZodType<Funding>;
