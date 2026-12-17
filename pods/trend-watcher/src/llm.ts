import OpenAI from 'openai';
import type { ChatCompletion, ChatCompletionCreateParamsNonStreaming } from 'openai/resources/chat/completions';
import { API_KEY, LLM_BASE_URL } from '@/config';
import { PyError } from '@/py';

/** The part of the OpenAI client the pod uses (a fake in tests). */
export interface ChatClient {
  chat: {
    completions: {
      create(body: ChatCompletionCreateParamsNonStreaming): PromiseLike<ChatCompletion>;
    };
  };
}

/** Same client as the original: OpenAI-compatible endpoint, `lm-studio` when no key is set. */
export function createClient(): ChatClient {
  return new OpenAI({ baseURL: LLM_BASE_URL, apiKey: API_KEY || 'lm-studio' });
}

/** `response.choices[0]`, raising what Python raised on an empty list. */
export function firstChoice(response: ChatCompletion): ChatCompletion.Choice {
  const choice = response.choices[0];
  if (choice === undefined) throw new PyError('list index out of range');
  return choice;
}
