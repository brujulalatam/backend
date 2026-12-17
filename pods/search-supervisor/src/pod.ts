import { pyGet, pyStr, pyStrip } from '@/py';
import { handleSmartSearch, loadConfig, type SearchConfig } from '@/search';
import { runLineLoop, writeLine } from '@/stdio';

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: unknown;
  result?: unknown;
  error?: { code: number; message: string };
}

/**
 * Handles one stdin line. Returns null for lines the Python pod ignored (blank or not JSON); throws for a
 * request that is valid JSON but not an object, which crashed the Python pod.
 */
export async function processLine(config: SearchConfig, rawLine: string): Promise<JsonRpcResponse | null> {
  const line = pyStrip(rawLine);
  if (!line) return null;

  let request: unknown;
  try {
    request = JSON.parse(line);
  } catch {
    return null;
  }

  const id = pyGet(request, 'id', 0);
  const method = pyGet(request, 'method', '');
  let params = pyGet(request, 'params', {});
  if (typeof params === 'string') {
    try {
      params = JSON.parse(params);
    } catch {
      params = { message: params };
    }
  }

  const response: JsonRpcResponse = { jsonrpc: '2.0', id };
  try {
    if (method === 'ping') {
      response.result = {
        status: 'ok',
        agent: 'search-supervisor',
        tavily_configured: Boolean(config.tavilyKey),
        embedding_url: config.embeddingUrl,
      };
    } else if (method === 'smart_search') {
      response.result = await handleSmartSearch(config, params);
    } else {
      response.error = { code: -32601, message: `method not found: ${pyStr(method)}` };
    }
  } catch (error) {
    response.error = { code: -32000, message: error instanceof Error ? error.message : String(error) };
  }
  return response;
}

/** Search supervisor pod: JSON-RPC 2.0 over stdio, one request at a time. */
export function runPod(): void {
  const config = loadConfig();
  runLineLoop(async (line) => {
    const response = await processLine(config, line);
    if (response) writeLine(response);
  });
}
