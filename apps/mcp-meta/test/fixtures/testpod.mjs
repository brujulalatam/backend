// Test pod used by the supervisor, router and e2e tests (port of the Go test/testpod). Requests are handled one at a
// time, like the Go loop: a slow method blocks the next line.
import process from 'node:process';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';

const podID = process.env.POD_REPLICA_ID ?? '';

function sorted(obj) {
  return Object.fromEntries(Object.keys(obj).sort().map((k) => [k, obj[k]]));
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

async function handle(req) {
  const resp = { jsonrpc: '2.0', id: req.id };
  const params = req.params && typeof req.params === 'object' && !Array.isArray(req.params) ? req.params : undefined;
  switch (req.method) {
    case 'ping':
      resp.result = sorted({ status: 'ok', replica: podID });
      break;
    case 'echo':
      resp.result = sorted({ ...(params ?? {}), handled_by: podID });
      break;
    case 'slow':
      await sleep(100);
      resp.result = sorted({ status: 'ok', replica: podID });
      break;
    case 'very_slow':
      await sleep(500);
      resp.result = sorted({ status: 'ok', replica: podID });
      break;
    case 'slow_call': {
      let duration = 2000;
      if (params && typeof params.duration_ms === 'number') duration = Math.trunc(params.duration_ms);
      await sleep(duration);
      resp.result = sorted({ status: 'ok', duration_ms: duration, replica: podID });
      break;
    }
    case 'crash':
      process.exit(1);
      break;
    case 'shutdown':
      resp.result = { status: 'ok' };
      process.stdout.write(JSON.stringify(resp) + '\n', () => process.exit(0));
      return 'exit';
    case 'call_external': {
      const p = params ?? { tool: 'test_tool' };
      const tool = typeof p.tool === 'string' && p.tool !== '' ? p.tool : 'test_tool';
      send({ jsonrpc: '2.0', id: req.id * 1000, method: '__mcp_meta_call__', params: { args: p.args ?? null, tool } });
      resp.result = sorted({ status: 'inter_pod_call_sent', requested_tool: tool });
      break;
    }
    case 'call_unknown_interpod':
      send({ jsonrpc: '2.0', id: req.id * 1000, method: 'unknown_interpod_method', params: {} });
      resp.result = { status: 'unknown_method_sent' };
      break;
    default:
      resp.error = { code: -32601, message: 'method not found: ' + req.method };
  }
  send(resp);
  return undefined;
}

let queue = Promise.resolve();
let exiting = false;
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    return;
  }
  // The Go struct has an int64 id: anything else fails to unmarshal and the line is skipped.
  if (!req || typeof req !== 'object' || (req.id !== undefined && req.id !== null && !Number.isInteger(req.id))) return;
  if (req.id === undefined || req.id === null) req.id = 0;
  queue = queue.then(async () => {
    if (exiting) return;
    if ((await handle(req)) === 'exit') exiting = true;
  });
});
rl.on('close', () => {
  queue.then(() => {
    if (!exiting) process.exit(0);
  });
});
