import { Keypair } from '@stellar/stellar-sdk';
import { HttpError } from '@/marketplace/http/errors';
import { TaskRecords } from '@/marketplace/store/task-records';
import { type Harness, json } from '@test/marketplace/support/app';

/**
 * Helpers shared by the route tests in this directory: fake mcp-meta A2A
 * replies, task seeding bound to a wallet, and capturing the FastAPI-style
 * `HttpError` a service throws.
 */

/** A JSON-RPC `message/send` reply from mcp-meta with the given text parts. */
export function a2aReply(options: {
  id?: string;
  contextId?: string | null;
  state?: string;
  texts?: string[];
}): Response {
  const result: Record<string, unknown> = {
    id: options.id ?? 'a2a-task-1',
    status: { state: options.state ?? 'completed' },
    artifacts: [{ parts: (options.texts ?? []).map((text) => ({ kind: 'text', text })) }],
  };
  if (options.contextId !== null) result.contextId = options.contextId ?? 'ctx-1';
  return json({ jsonrpc: '2.0', id: 1, result });
}

/** A JSON-RPC error reply from mcp-meta. */
export function a2aError(message: string): Response {
  return json({ jsonrpc: '2.0', id: 1, error: { code: -32000, message } });
}

/** The parsed JSON body of a fake request. */
export function bodyOf(init: RequestInit): Record<string, unknown> {
  return JSON.parse(String(init.body)) as Record<string, unknown>;
}

/** The text of the A2A message sent in a `message/send` request body. */
export function a2aText(init: RequestInit): string {
  const params = bodyOf(init).params as { message: { parts: { text: string }[] } };
  return params.message.parts[0]?.text ?? '';
}

/**
 * Save a task bound to a fresh wallet (as `_save_task` would) and return the
 * wallet plus the `Authorization` header that reads it.
 */
export async function seedTask(
  h: Harness,
  taskId: string,
  data: Record<string, unknown>,
): Promise<{ wallet: string; headers: Record<string, string> }> {
  const wallet = Keypair.random().publicKey();
  await h.app.get(TaskRecords).save(taskId, { task_id: taskId, wallet_address: wallet, ...data });
  return { wallet, headers: { authorization: `Bearer ${h.bearer(wallet)}` } };
}

/** The `HttpError` a call throws (fails the test when it throws nothing or something else). */
export async function httpErrorOf(call: () => unknown): Promise<HttpError> {
  try {
    await call();
  } catch (error) {
    if (error instanceof HttpError) return error;
    throw error;
  }
  throw new Error('expected an HttpError, nothing was thrown');
}

export function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
