/** Settings of the code review module, read from the API's environment at startup. */
export interface CodeReviewConfig {
  /** `GITHUB_WEBHOOK_SECRET`: verifies `X-Hub-Signature-256`. Null turns the webhook route off (503). */
  webhookSecret: string | null;
  /** `BOT_API_KEY`: the bot's bearer token for `/api/v2/bot/*`. Null turns the bot API off (503). */
  botApiKey: string | null;
  /** `GITHUB_CLIENT_ID` + `GITHUB_CLIENT_SECRET`: the GitHub App's OAuth client. Null turns sign-in off. */
  oauth: { clientId: string; clientSecret: string } | null;
  /** `GITHUB_APP_SLUG`: for the install link; the bot's reported slug wins when this is unset. */
  appSlug: string | null;
  /** `CODE_REVIEW_SESSION_SECRET`: encrypts GitHub tokens at rest and seals the OAuth state cookie. */
  sessionSecret: string | null;
  /** `CODE_REVIEW_ADMIN_IDS`: numeric GitHub user ids, comma separated, of who approves the waitlist. */
  adminIds: number[];
  /** `DASHBOARD_URL`: where sign-in redirects to. */
  dashboardUrl: string;
  /** `API_PUBLIC_URL`: this API's public origin, for the OAuth callback URL and secure cookies. */
  publicUrl: string;
  /**
   * `CODE_REVIEW_STELLAR_*`: read-only access to Lyzard's PR-state contract, to check report records. Null: no
   * ledger. Prefixed because the marketplace's `STELLAR_*` settings may name a different network.
   */
  ledger: { network: 'testnet' | 'mainnet'; rpcUrl: string; contractId: string } | null;
}

const DEFAULT_RPC_URLS: Record<string, string | undefined> = { testnet: 'https://soroban-testnet.stellar.org' };

const text = (value: string | undefined): string | null => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
};

const origin = (value: string | null, fallback: string): string => (value ?? fallback).replace(/\/+$/, '');

export function loadCodeReviewConfig(env: NodeJS.ProcessEnv = process.env): CodeReviewConfig {
  const clientId = text(env.GITHUB_CLIENT_ID);
  const clientSecret = text(env.GITHUB_CLIENT_SECRET);
  const network = env.CODE_REVIEW_STELLAR_NETWORK?.trim() === 'mainnet' ? 'mainnet' : 'testnet';
  const contractId = text(env.CODE_REVIEW_STELLAR_CONTRACT_ID);
  const rpcUrl = text(env.CODE_REVIEW_STELLAR_RPC_URL) ?? DEFAULT_RPC_URLS[network] ?? null;
  return {
    webhookSecret: text(env.GITHUB_WEBHOOK_SECRET),
    botApiKey: text(env.BOT_API_KEY),
    oauth: clientId && clientSecret ? { clientId, clientSecret } : null,
    appSlug: text(env.GITHUB_APP_SLUG),
    sessionSecret: text(env.CODE_REVIEW_SESSION_SECRET),
    adminIds: (env.CODE_REVIEW_ADMIN_IDS ?? '')
      .split(',')
      .map((id) => Number(id.trim()))
      .filter((id) => Number.isSafeInteger(id) && id > 0),
    dashboardUrl: origin(text(env.DASHBOARD_URL), 'http://localhost:3002'),
    publicUrl: origin(text(env.API_PUBLIC_URL), 'http://localhost:5050'),
    ledger: contractId && rpcUrl ? { network, rpcUrl, contractId } : null,
  };
}

/** Variables that leave part of the module off, for a warning at startup. */
export function missingSettings(config: CodeReviewConfig): string[] {
  const missing: string[] = [];
  if (!config.webhookSecret) missing.push('GITHUB_WEBHOOK_SECRET (webhooks)');
  if (!config.botApiKey) missing.push('BOT_API_KEY (bot API)');
  if (!config.oauth) missing.push('GITHUB_CLIENT_ID/GITHUB_CLIENT_SECRET (sign-in)');
  if (!config.sessionSecret) missing.push('CODE_REVIEW_SESSION_SECRET (sign-in)');
  if (config.adminIds.length === 0) missing.push('CODE_REVIEW_ADMIN_IDS (nobody can approve the waitlist)');
  return missing;
}
