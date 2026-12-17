import { STATUS_CODES } from 'node:http';
import { Injectable } from '@nestjs/common';
import { RuntimeError } from '@/marketplace/common/py';
import { fetchWithTimeout, StellarChain } from '@/marketplace/stellar/chain';

/**
 * HTTP client for mcp-meta: tool execution and A2A `message/send`, plus the
 * SSE stream. Port of `research_agent.mcp_client`.
 */
export const DEFAULT_MCP_URL = 'http://127.0.0.1:9876';

export interface A2AResult {
  task_id: string;
  context_id: string | null;
  status: string;
  output: string | null;
  raw: Record<string, unknown>;
}

export interface StreamEvent {
  event: string;
  data: unknown;
}

/** `httpx.Response.raise_for_status()`. */
export class HttpStatusError extends Error {
  override name = 'HTTPStatusError';
}

const HTTPX_ERROR_TYPES: Record<number, string> = {
  1: 'Informational response',
  3: 'Redirect response',
  4: 'Client error',
  5: 'Server error',
};

/**
 * httpx 0.28 `raise_for_status()`, message included. The reason phrase is the
 * server's own (httpx reads it from the HTTP/1.1 status line), with the
 * standard one when the response has none.
 */
function raiseForStatus(resp: Response, url: string): void {
  if (resp.status >= 200 && resp.status < 300) return;
  const kind = HTTPX_ERROR_TYPES[Math.floor(resp.status / 100)] ?? 'Invalid status code';
  const reason = resp.statusText || STATUS_CODES[resp.status] || '';
  const location = resp.headers.get('location');
  const redirect = location !== null && [301, 302, 303, 307, 308].includes(resp.status) ? `Redirect location: '${location}'\n` : '';
  throw new HttpStatusError(
    `${kind} '${resp.status} ${reason}' for url '${url}'\n${redirect}` +
      `For more information check: https://developer.mozilla.org/en-US/docs/Web/HTTP/Status/${resp.status}`,
  );
}

function textParts(result: Record<string, unknown>): string[] {
  const parts: string[] = [];
  const artifacts = Array.isArray(result.artifacts) ? result.artifacts : [];
  for (const artifact of artifacts as Record<string, unknown>[]) {
    const items = Array.isArray(artifact?.parts) ? (artifact.parts as Record<string, unknown>[]) : [];
    for (const part of items) if (part?.text) parts.push(String(part.text));
  }
  return parts;
}

@Injectable()
export class McpClient {
  constructor(private readonly chain: StellarChain) {}

  url(): string {
    return process.env.MCP_META_URL ?? DEFAULT_MCP_URL;
  }

  headers(): Record<string, string> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    const apiKey = process.env.MCP_META_API_KEY || process.env.AUTH_FREE_KEY || '';
    if (apiKey) headers['X-API-Key'] = apiKey;
    return headers;
  }

  /** GET with the mcp-meta auth headers. */
  get(path: string, timeoutSeconds: number): Promise<Response> {
    return fetchWithTimeout(this.chain.fetch, `${this.url()}${path}`, { headers: this.headers() }, timeoutSeconds);
  }

  /** POST JSON with the mcp-meta auth headers. */
  post(path: string, body: unknown, timeoutSeconds: number): Promise<Response> {
    return fetchWithTimeout(
      this.chain.fetch,
      `${this.url()}${path}`,
      { method: 'POST', headers: this.headers(), body: JSON.stringify(body) },
      timeoutSeconds,
    );
  }

  /** Invoke a tool through `/v1/execute`; returns `result` or throws. */
  async executeTool(toolName: string, args: Record<string, unknown>, timeout = 60): Promise<unknown> {
    const url = `${this.url()}/v1/execute`;
    const resp = await this.post('/v1/execute', { tool: toolName, arguments: args, timeout: Math.trunc(timeout) }, timeout + 5);
    raiseForStatus(resp, url);
    const data = (await resp.json()) as Record<string, unknown>;
    if (data.error) throw new RuntimeError(`MCP-Meta execution error: ${String(data.error)}`);
    return data.result ?? {};
  }

  /** A2A `message/send`; returns the completed task with its text output joined. */
  async sendA2aMessage(
    text: string,
    options: { contextId?: string | null; skillId?: string | null; timeout?: number } = {},
  ): Promise<A2AResult> {
    const params: Record<string, unknown> = { message: { role: 'user', parts: [{ kind: 'text', text }] } };
    if (options.contextId) params.contextId = options.contextId;
    if (options.skillId) params.metadata = { skillId: options.skillId };
    const url = `${this.url()}/a2a`;
    const resp = await this.post('/a2a', { jsonrpc: '2.0', id: 1, method: 'message/send', params }, options.timeout ?? 120);
    raiseForStatus(resp, url);
    const data = (await resp.json()) as Record<string, unknown>;
    if (data.error) {
      const err = data.error;
      const msg =
        err && typeof err === 'object' && !Array.isArray(err)
          ? String((err as Record<string, unknown>).message ?? JSON.stringify(err))
          : String(err);
      throw new RuntimeError(`A2A error: ${msg}`);
    }
    const result = (data.result ?? {}) as Record<string, unknown>;
    const parts = textParts(result);
    const status = (result.status ?? {}) as Record<string, unknown>;
    return {
      task_id: (result.id as string | undefined) ?? '',
      context_id: (result.contextId as string | undefined) ?? options.contextId ?? null,
      status: (status.state as string | undefined) ?? 'unknown',
      output: parts.length ? parts.join('\n\n') : null,
      raw: result,
    };
  }

  /** A2A over `/a2a/stream`: yields `{event, data}` for every SSE `data:` line. */
  async *streamA2aMessage(
    text: string,
    options: { contextId?: string | null; skillId?: string | null; timeout?: number } = {},
  ): AsyncGenerator<StreamEvent> {
    const payload: Record<string, unknown> = { message: { role: 'user', parts: [{ kind: 'text', text }] } };
    if (options.contextId) payload.contextId = options.contextId;
    if (options.skillId) payload.metadata = { skillId: options.skillId };
    const url = `${this.url()}/a2a/stream`;
    // httpx applies its timeout to each read, not to the whole stream: a long
    // debate keeps streaming as long as events keep arriving.
    const controller = new AbortController();
    const idleMs = (options.timeout ?? 180) * 1000;
    let timer = setTimeout(() => controller.abort(), idleMs);
    const touch = () => {
      clearTimeout(timer);
      timer = setTimeout(() => controller.abort(), idleMs);
    };
    try {
      const resp = await this.chain.fetch(url, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      raiseForStatus(resp, url);
      if (!resp.body) return;
      const decoder = new TextDecoder();
      let buffer = '';
      let eventType = 'message';
      const handle = function* (line: string): Generator<StreamEvent> {
        if (line.startsWith('event: ')) {
          eventType = line.slice(7).trim();
        } else if (line.startsWith('data: ')) {
          let data: unknown;
          try {
            data = JSON.parse(line.slice(6));
          } catch {
            data = { raw: line.slice(6) };
          }
          yield { event: eventType, data };
        }
      };
      for await (const chunk of resp.body as unknown as AsyncIterable<Uint8Array>) {
        touch();
        buffer += decoder.decode(chunk, { stream: true });
        let index: number;
        while ((index = buffer.search(/\r\n|\n|\r/)) >= 0) {
          const line = buffer.slice(0, index);
          const sepLength = buffer.startsWith('\r\n', index) ? 2 : 1;
          buffer = buffer.slice(index + sepLength);
          yield* handle(line);
        }
      }
      buffer += decoder.decode();
      if (buffer) yield* handle(buffer);
    } finally {
      clearTimeout(timer);
    }
  }
}
