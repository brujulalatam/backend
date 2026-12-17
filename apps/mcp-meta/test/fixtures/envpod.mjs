// Pod fixture for the environment tests: "env" answers with the variables the process inherited, "shutdown" exits.
import process from 'node:process';
import { createInterface } from 'node:readline';

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    return;
  }
  const resp = { jsonrpc: '2.0', id: req.id };
  switch (req.method) {
    case 'env':
      resp.result = { env: { ...process.env } };
      break;
    case 'ping':
      resp.result = { status: 'ok' };
      break;
    case 'shutdown':
      resp.result = { status: 'ok' };
      process.stdout.write(JSON.stringify(resp) + '\n', () => process.exit(0));
      return;
    default:
      resp.error = { code: -32601, message: 'method not found: ' + req.method };
  }
  process.stdout.write(JSON.stringify(resp) + '\n');
});
rl.on('close', () => process.exit(0));
