/** A wallet somebody proved to be theirs. */
export interface LinkedWallet {
  wallet: string;
  linked_at: number;
}

/** Whether a wallet can pay. */
export interface WalletState {
  wallet: string;
  /** The person who linked it was approved, so it may pay agents. */
  approved: boolean;
  has_trustline: boolean;
  usdc_balance: string;
  usdc_contract: string;
}

/** What was done to get a wallet ready on testnet, and what is left for it to sign. */
export interface Preparation extends WalletState {
  trustline_xdr: string | null;
  mint_tx: string | null;
}

export interface Funding {
  wallet: string;
  funded: true;
}
