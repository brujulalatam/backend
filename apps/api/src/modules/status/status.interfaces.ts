export interface ServiceStatus {
  network: string;
  horizon_url: string;
  horizon_reachable: boolean;
  payments: { trustless_work: boolean; escrow_v2: boolean; x402: boolean };
  orchestrator: {
    configured: boolean;
    public_key: string | null;
    /** Null when it cannot be read. */
    xlm_balance: number | null;
    min_balance_xlm: number;
    low_balance: boolean;
  };
}
