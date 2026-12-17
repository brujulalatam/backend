import { pyStrip } from '@/py';
import { runLineLoop, writeLine } from '@/stdio';
import { handleRequest, type JsonRpcResponse, type KuraiConfig, loadConfig } from '@/tools';

export const PARSE_ERROR_RESPONSE: JsonRpcResponse = {
  jsonrpc: '2.0',
  id: null,
  error: { code: -32700, message: 'Parse error' },
};

/**
 * Handles one stdin line: returns the response to write (null for blank lines) and whether the pod must
 * exit right after writing it (`shutdown`).
 */
export async function processLine(
  config: KuraiConfig,
  rawLine: string,
): Promise<{ response: JsonRpcResponse; exit: boolean } | null> {
  const line = pyStrip(rawLine);
  if (!line) return null;

  let request: unknown;
  try {
    request = JSON.parse(line);
  } catch {
    return { response: PARSE_ERROR_RESPONSE, exit: false };
  }

  const response = await handleRequest(config, request);
  const isShutdown = (request as { method?: unknown }).method === 'shutdown' && response.result !== undefined;
  return { response, exit: isShutdown };
}

/** Kurai pod: JSON-RPC 2.0 over stdio, one request at a time. */
export function runPod(): void {
  const config = loadConfig();
  runLineLoop(async (line) => {
    const outcome = await processLine(config, line);
    if (!outcome) return;
    writeLine(outcome.response);
    if (outcome.exit) return 'exit';
  });
}
