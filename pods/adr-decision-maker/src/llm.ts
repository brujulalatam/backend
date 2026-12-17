import { applyInt, applyString, fieldValues, goJson, isObject } from '@/gojson';

export interface LlmConfig {
  apiKey: string;
  baseURL: string;
  model: string;
}

export interface ChatMessage {
  content: string;
  role: string;
}

export interface LlmOptions {
  maxTokens: number;
  temperature: number;
}

export interface LlmResult {
  content: string;
  tokensIn: number;
  tokensOut: number;
}

export function loadLlmConfig(env: NodeJS.ProcessEnv): LlmConfig {
  return {
    apiKey: env.OPENROUTER_API_KEY || 'lm-studio',
    baseURL: env.LLM_BASE_URL || 'https://openrouter.ai/api/v1',
    // Works on both OpenRouter and LM Studio (LM Studio ignores the model).
    model: env.LLM_MODEL || 'deepseek/deepseek-chat',
  };
}

export function chatMessage(role: string, content: string): ChatMessage {
  return { content, role };
}

function describeFetchError(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as Error & { cause?: unknown }).cause;
    if (cause instanceof Error && cause.message) return cause.message;
    return error.message;
  }
  return String(error);
}

interface Completion {
  choices: number;
  content: string;
  promptTokens: number;
  completionTokens: number;
}

/** Reads the completion the way the Go struct decoder did (unknown fields ignored, type mismatches left at zero). */
export function parseCompletion(body: string): Completion {
  const completion: Completion = { choices: 0, content: '', promptTokens: 0, completionTokens: 0 };
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    return completion;
  }
  if (!isObject(data)) return completion;

  let choices: unknown[] = [];
  for (const candidate of fieldValues(data, 'choices')) {
    if (candidate === null) choices = [];
    else if (Array.isArray(candidate)) choices = candidate;
  }
  completion.choices = choices.length;
  const first = choices[0];
  if (isObject(first)) {
    for (const message of fieldValues(first, 'message')) {
      if (isObject(message)) completion.content = applyString(completion.content, message, 'content');
    }
  }
  for (const usage of fieldValues(data, 'usage')) {
    if (!isObject(usage)) continue;
    completion.promptTokens = applyInt(completion.promptTokens, usage, 'prompt_tokens');
    completion.completionTokens = applyInt(completion.completionTokens, usage, 'completion_tokens');
  }
  return completion;
}

/** POST {baseURL}/chat/completions; errors carry the same text as the Go pod ("openrouter: ...", "no choices"). */
export async function callLLM(config: LlmConfig, messages: ChatMessage[], options: LlmOptions): Promise<LlmResult> {
  const url = `${config.baseURL}/chat/completions`;
  const body = goJson({
    max_tokens: options.maxTokens,
    messages,
    model: config.model,
    temperature: options.temperature,
  });

  let response: Response;
  try {
    response = await globalThis.fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.apiKey}` },
      body,
    });
  } catch (error) {
    throw new Error(`openrouter: Post "${url}": ${describeFetchError(error)}`, { cause: error });
  }
  const data = await response.text();
  if (response.status !== 200) throw new Error(`openrouter ${response.status}: ${data}`);

  const completion = parseCompletion(data);
  if (completion.choices === 0) throw new Error('no choices');
  return { content: completion.content, tokensIn: completion.promptTokens, tokensOut: completion.completionTokens };
}
