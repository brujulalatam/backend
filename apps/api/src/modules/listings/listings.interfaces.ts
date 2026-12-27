/** An agent of the previous registry. */
export interface Listing {
  handle: string;
  agent: string;
  tier: string;
  capabilities: string[];
  rate_xlm: number;
  reputation: number;
}

export interface Balance {
  asset: string;
  balance: string;
}

export interface ListingDetail extends Listing {
  balances: Balance[];
  /** What the account says about itself on the network. */
  manifest: { capabilities: string[]; model_tier: string | null; rate_stroops: number | null };
}

export interface Match extends Listing {
  /** How sure the knowledge graph is that this one fits, or null when it has no opinion. */
  confidence: number | null;
}

export interface NewListing {
  handle: string;
  url: string;
  capabilities: string[];
  tier: string;
  rate_stroops: number;
  max_tokens: number;
}

export interface Deactivation {
  handle: string;
  tx_hash: string;
  /** False when the network has not confirmed it yet. */
  confirmed: boolean;
}
