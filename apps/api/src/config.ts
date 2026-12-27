import { type ApiOptions, ERROR_CODES, ERRORS_ANYWHERE } from '@brujula/http';

/** Process-wide settings of the API, read once at startup. */
export interface ApiConfig {
  port: number;
  databaseUrl: string;
  /** Where the API is published, for its documentation. */
  publicUrl: string;
  /** Origins allowed by CORS, e.g. `https://app.agentbrujula.com`. */
  allowedOrigins: string[];
  /** The header with the caller's address that the proxy in front always overwrites. Empty: the socket's. */
  clientIpHeader: string;
}

export function loadApiConfig(env: NodeJS.ProcessEnv = process.env): ApiConfig {
  const databaseUrl = env.DATABASE_URL?.trim();
  if (!databaseUrl) throw new Error('DATABASE_URL is required');
  return {
    port: Number(env.PORT ?? 5050),
    databaseUrl,
    publicUrl: (env.API_PUBLIC_URL?.trim() || 'https://api.agentbrujula.com').replace(/\/+$/, ''),
    allowedOrigins: (env.ALLOWED_ORIGINS ?? 'http://localhost:3002')
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean),
    clientIpHeader: env.RATE_LIMIT_IP_HEADER?.trim() ?? '',
  };
}

const DESCRIPTION = `
The API of Agent Brújula: find AI agents, pay them on Stellar when they deliver, and review code with Lyzard.

**Every answer has the same form**: \`{ "status", "message", "code", "data" }\`. Decide by \`code\`; \`message\` is a
sentence in English for whoever develops, and \`data\` is what was asked for, or what explains a refusal. A field that
is not valid comes in \`data.errors\` as \`{ "field", "code", "message" }\`.

**Three kinds of callers**, all with \`Authorization: Bearer\`:

- a wallet, with the token of \`POST /api/v2/sessions\` (it signs a message; it never sends a transaction to sign in);
- a person, with the GitHub session of \`/api/v2/github-sessions\`;
- the Lyzard bot, with its key.

**Lists** take \`limit\` and \`offset\` and answer \`{ "items", "total", "limit", "offset" }\`. **Amounts of USDC** are
decimal strings with up to 7 decimals. **Paid calls** use x402: without a payment they answer 402 with the price.

The API never has the key of a wallet: it prepares transactions, the wallet signs them, and the API sends them.

**Any call can be refused** with one of these, besides what each one lists:

| Status | Code | Why |
| --- | --- | --- |
${ERRORS_ANYWHERE.map((code) => `| ${ERROR_CODES[code].status} | \`${code}\` | ${ERROR_CODES[code].message} |`).join('\n')}
`.trim();

type HttpSettings = Pick<ApiConfig, 'publicUrl' | 'allowedOrigins' | 'clientIpHeader'>;

export function apiOptions({ publicUrl, allowedOrigins, clientIpHeader }: HttpSettings): ApiOptions {
  return { title: 'Agent Brújula API', description: DESCRIPTION, publicUrl, allowedOrigins, clientIpHeader };
}
