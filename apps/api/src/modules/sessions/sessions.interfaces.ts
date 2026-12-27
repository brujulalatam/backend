/** What a wallet signs to sign in. */
export interface Challenge {
  message: string;
  nonce: string;
  audience: string;
  network: string;
  issued_at: number;
  expires_at: number;
  expires_in: number;
}

export interface WalletSession {
  token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
  refresh_expires_in: number;
}

/** The signed message a session starts with. */
export interface SignedMessage {
  wallet: string;
  message: string;
  signature: string;
}
