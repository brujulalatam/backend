import { homedir } from 'node:os';
import { join } from 'node:path';

export interface HebbianConfig {
  dbPath: string;
  llmBaseUrl: string;
  llmApiKey: string;
  llmModel: string;
  databaseUrl: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): HebbianConfig {
  return {
    dbPath: env.HEBBIAN_DB_PATH ?? join(homedir(), '.hebbian', 'knowledge.db'),
    llmBaseUrl: env.OPENROUTER_URL ?? 'https://openrouter.ai/api/v1',
    llmApiKey: env.OPENROUTER_API_KEY ?? '',
    llmModel: env.HEBBIAN_LLM_MODEL ?? 'google/gemini-2.0-flash-001',
    databaseUrl: env.DATABASE_URL ?? '',
  };
}
