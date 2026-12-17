/** Process-wide settings of the API, read once at startup. */
export interface ApiConfig {
  port: number;
  databaseUrl: string;
  /** Origins allowed by CORS, e.g. `https://app.agentbrujula.com`. */
  allowedOrigins: string[];
}

export function loadApiConfig(env: NodeJS.ProcessEnv = process.env): ApiConfig {
  const databaseUrl = env.DATABASE_URL?.trim();
  if (!databaseUrl) throw new Error('DATABASE_URL is required');
  return {
    port: Number(env.PORT ?? 5050),
    databaseUrl,
    allowedOrigins: (env.ALLOWED_ORIGINS ?? 'http://localhost:3002')
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean),
  };
}
