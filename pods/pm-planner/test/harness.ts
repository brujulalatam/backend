import { PassThrough } from 'node:stream';
import type { ChatCompletion, ChatCompletionCreateParamsNonStreaming } from 'openai/resources/chat/completions';
import type { ChatClient } from '@/llm';
import { type PlannerConfig, loadConfig } from '@/config';
import { startPod } from '@/pod';

export type Message = Record<string, unknown>;

/** A chat completion with one choice. */
export function completion(content: string | null, finishReason = 'stop', extra: Record<string, unknown> = {}): ChatCompletion {
  return {
    id: 'chatcmpl-test',
    object: 'chat.completion',
    created: 0,
    model: 'test-model',
    choices: [
      {
        index: 0,
        finish_reason: finishReason,
        logprobs: null,
        message: { role: 'assistant', content, refusal: null, ...extra },
      },
    ],
  } as ChatCompletion;
}

/** A fake OpenAI client that answers from a queue and records every request. */
export function fakeClient(replies: Array<string | Error | ChatCompletion>): {
  client: ChatClient;
  calls: ChatCompletionCreateParamsNonStreaming[];
} {
  const calls: ChatCompletionCreateParamsNonStreaming[] = [];
  const client: ChatClient = {
    chat: {
      completions: {
        create: async (body) => {
          calls.push(structuredClone(body));
          const reply = replies.shift();
          if (reply === undefined) throw new Error('no fake reply queued');
          if (reply instanceof Error) throw reply;
          return typeof reply === 'string' ? completion(reply) : reply;
        },
      },
    },
  };
  return { client, calls };
}

/** Planner settings for tests: the defaults plus a key, so the model is called. */
export function testConfig(overrides: Partial<PlannerConfig> = {}): PlannerConfig {
  return { ...loadConfig({}), apiKey: 'test-key', model: 'test-model', ...overrides };
}

/** A completion whose message calls the given tools with JSON arguments. */
export function toolCompletion(
  calls: Array<{ name: string; args: unknown }>,
  options: { content?: string | null; finishReason?: string } = {},
): ChatCompletion {
  return completion(options.content ?? null, options.finishReason ?? 'tool_calls', {
    tool_calls: calls.map((call, index) => ({
      id: `call_${index}`,
      type: 'function',
      function: { name: call.name, arguments: typeof call.args === 'string' ? call.args : JSON.stringify(call.args) },
    })),
  });
}

/** Runs the pod on in-memory streams and collects every response. */
export async function runRequests(
  client: ChatClient,
  requests: Array<Message | string>,
  config: PlannerConfig = testConfig(),
): Promise<Message[]> {
  const input = new PassThrough();
  const output: Message[] = [];
  const done = startPod({ input, write: (line) => output.push(JSON.parse(line) as Message), client, config });
  for (const request of requests) {
    input.write(`${typeof request === 'string' ? request : JSON.stringify(request)}\n`);
  }
  input.end();
  await done;
  return output;
}
