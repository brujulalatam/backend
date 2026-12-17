export interface ModeratorConfig {
  /** Base URL of mcp-meta's HTTP API (the moderator calls the other ADR pods through POST /v1/execute). */
  mcpURL: string;
  /** Sent as X-API-Key when set. */
  apiKey: string;
}

export function loadModeratorConfig(env: NodeJS.ProcessEnv): ModeratorConfig {
  return {
    mcpURL: env.MCP_META_URL || 'http://127.0.0.1:9876',
    apiKey: env.AUTH_FREE_KEY || env.MCP_META_API_KEY || '',
  };
}
