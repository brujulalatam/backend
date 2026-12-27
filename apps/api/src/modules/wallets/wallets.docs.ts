import { APPROVED_PERSON, PERSON } from '@brujula/code-review';
import { defineEndpoint, pageSchema, PUBLIC } from '@brujula/http';
import { WALLET } from '@/access/policies';
import {
  FundingSchema,
  LinkBody,
  LinkedWalletSchema,
  PreparationSchema,
  WalletParams,
  WalletsQuery,
  WalletStateSchema,
} from '@/modules/wallets/wallets.schemas';

export const WALLETS = {
  path: 'wallets',
  title: 'Wallets',
  description: 'The Stellar wallets of a person, and getting a wallet ready to pay on the test network. Only a wallet linked by an approved person may pay agents.',
};

export const listWallets = defineEndpoint({
  method: 'GET',
  path: '/',
  summary: 'See my wallets',
  description: 'The wallets linked to the GitHub account signed in, the last one first.',
  access: PERSON,
  query: WalletsQuery,
  answer: pageSchema(LinkedWalletSchema),
  message: 'The wallets',
});

export const getWallet = defineEndpoint({
  method: 'GET',
  path: '/:wallet',
  summary: 'See whether my wallet can pay',
  description: 'Whether the wallet signed in is approved, can hold USDC and how much it has. It only reads; nothing is prepared or sent.',
  access: WALLET,
  params: WalletParams,
  answer: WalletStateSchema,
  message: 'The wallet',
  errors: ['wallet_mismatch'],
});

export const linkWallet = defineEndpoint({
  method: 'PUT',
  path: '/:wallet',
  summary: 'Link a wallet to my account',
  description:
    'Needs both proofs: the GitHub session of an approved person in `Authorization`, and the session of the wallet in the body. A wallet belongs to one person: the last one who proved to have it.',
  access: APPROVED_PERSON,
  limit: '30/minute',
  params: WalletParams,
  body: LinkBody,
  answer: LinkedWalletSchema,
  message: 'Wallet linked',
  errors: ['wallet_session_invalid', 'wallet_session_expired', 'wallet_mismatch'],
});

export const unlinkWallet = defineEndpoint({
  method: 'DELETE',
  path: '/:wallet',
  summary: 'Unlink a wallet',
  description: 'The wallet may not pay agents until somebody links it again. What it already paid for goes on, and its results stay open to it.',
  access: PERSON,
  params: WalletParams,
  message: 'Wallet unlinked',
  errors: ['not_found'],
});

export const fundWallet = defineEndpoint({
  method: 'POST',
  path: '/:wallet/funding',
  summary: 'Get test XLM',
  description: 'Creates the account on the test network with XLM for its fees. On the public network an account has to be funded from outside.',
  access: PUBLIC,
  limit: '5/minute',
  params: WalletParams,
  answer: FundingSchema,
  message: 'Account funded',
  errors: ['funding_unavailable', 'funding_failed'],
});

export const prepareWallet = defineEndpoint({
  method: 'POST',
  path: '/:wallet/preparation',
  summary: 'Get my wallet ready to pay',
  description:
    'On the test network only. Without a trustline it answers the transaction that creates one: sign it, send it and call again. With a trustline and no USDC, it gives the wallet 1000 test USDC. With USDC it changes nothing.',
  access: WALLET,
  limit: '10/hour',
  params: WalletParams,
  answer: PreparationSchema,
  message: 'The wallet',
  errors: ['wallet_mismatch', 'test_usdc_unavailable', 'account_not_found', 'mint_cooldown', 'funding_failed', 'not_configured'],
});
