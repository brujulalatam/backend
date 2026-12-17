/**
 * OpenAI-compatible LLM providers. Port of `research_agent.provider` (only
 * the two the server used: OpenRouter when `OPENROUTER_API_KEY` is set,
 * otherwise a local LM Studio).
 */
export interface ProviderConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
}

export function lmStudio(): ProviderConfig {
  return { baseUrl: 'http://localhost:1234/v1', apiKey: 'lm-studio', model: 'qwen2.5-7b-instruct' };
}

export function openRouter(env: Record<string, string | undefined> = process.env): ProviderConfig {
  return {
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: env.OPENROUTER_API_KEY ?? '',
    model: env.OPENROUTER_MODEL ?? 'google/gemini-2.0-flash-001',
  };
}

/** `OPENROUTER if OPENROUTER.api_key else LM_STUDIO`. */
export function activeProvider(env: Record<string, string | undefined> = process.env): ProviderConfig {
  const router = openRouter(env);
  return router.apiKey ? router : lmStudio();
}

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * One chat completion; returns the message content (or null when the
 * provider returns none). Throws on network errors and non-2xx answers.
 * The OpenAI SDK's default timeout (600 s) is kept; its automatic retries are not.
 */
export async function chatCompletion(
  provider: ProviderConfig,
  body: { model: string; messages: { role: string; content: string }[]; temperature?: number; max_tokens?: number },
  options: { fetch?: Fetch; timeoutSeconds?: number } = {},
): Promise<string | null> {
  const http = options.fetch ?? globalThis.fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), (options.timeoutSeconds ?? 600) * 1000);
  try {
    const resp = await http(`${provider.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${provider.apiKey}` },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (resp.status < 200 || resp.status >= 300) throw new Error(`LLM provider answered ${resp.status}`);
    const data = (await resp.json()) as { choices?: { message?: { content?: string | null } }[] };
    return data.choices?.[0]?.message?.content ?? null;
  } finally {
    clearTimeout(timer);
  }
}
