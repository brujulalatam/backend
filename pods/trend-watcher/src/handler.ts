import type { PodContext } from '@/context';
import type { LineWriter } from '@/runtime';
import { AGENT, TOOLS } from '@/tools';
import { type Dict, errorText, isDict, pyGet, pyStr, pyStrip } from '@/py';

/** Handles one JSON-RPC line and writes exactly one response line for it. */
export async function processRequest(ctx: PodContext, line: string, write: LineWriter): Promise<void> {
  const trimmed = pyStrip(line);
  if (!trimmed) return;
  let req: unknown;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (!isDict(req)) return;

  const reqId = pyGet(req, 'id', 0);
  const method = pyGet(req, 'method', '');
  let params = pyGet(req, 'params', {});
  if (typeof params === 'string') {
    try {
      params = JSON.parse(params);
    } catch {
      params = { message: params };
    }
  }

  const resp: Dict = { jsonrpc: '2.0', id: reqId };
  try {
    const tool = typeof method === 'string' ? TOOLS.get(method) : undefined;
    if (method === 'ping') {
      resp.result = { status: 'ok', agent: AGENT };
    } else if (tool) {
      resp.result = await tool(ctx, params);
    } else {
      resp.error = { code: -32601, message: `method not found: ${pyStr(method)}` };
    }
  } catch (exc) {
    resp.error = { code: -32000, message: errorText(exc) };
  }

  write(JSON.stringify(resp));
}
