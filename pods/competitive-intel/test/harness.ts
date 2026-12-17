import { PassThrough } from 'node:stream';
import type { ChatCompletion, ChatCompletionCreateParamsNonStreaming } from 'openai/resources/chat/completions';
import type { ChatClient } from '@/llm';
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

/** Runs the pod on in-memory streams. */
export function startHarness(client: ChatClient, interPodTimeoutMs?: number) {
  const input = new PassThrough();
  const output: Message[] = [];
  const waiters: Array<() => void> = [];
  const answered = new Set<unknown>();
  const done = startPod({
    input,
    write: (line) => {
      output.push(JSON.parse(line) as Message);
      waiters.splice(0).forEach((wake) => wake());
    },
    client,
    model: 'test-model',
    interPodTimeoutMs,
  });

  return {
    output,
    done,
    send(message: Message | string): void {
      input.write(`${typeof message === 'string' ? message : JSON.stringify(message)}\n`);
    },
    /** The first output message matching `predicate`, waiting for it if needed. */
    async waitFor(predicate: (message: Message) => boolean, timeoutMs = 3000): Promise<Message> {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const found = output.find(predicate);
        if (found) return found;
        if (Date.now() > deadline) throw new Error(`timed out; output so far: ${JSON.stringify(output)}`);
        await new Promise<void>((resolve) => {
          waiters.push(resolve);
          setTimeout(resolve, 20);
        });
      }
    },
    /** Answers the inter-pod call for `tool` with `answer` (merged into the response). */
    async answerCall(tool: string, answer: Message): Promise<Message> {
      const call = await this.waitFor(
        (m) => m.method === '__mcp_meta_call__' && (m.params as Message).tool === tool && !answered.has(m.id),
      );
      answered.add(call.id);
      this.send({ jsonrpc: '2.0', id: call.id, ...answer });
      return call;
    },
    async close(): Promise<void> {
      input.end();
      await done;
    },
  };
}
