#!/usr/bin/env node
// Send tool-registry-v2's five owner calls from the backend, one transaction each, and record them.
//
//   register(owner, handle, profile)   the owner lists an agent
//   update(handle, profile)            the owner changes its terms
//   set_active(handle, false)          the owner pauses it
//   propose_owner(handle, new_owner)   the owner offers it to another account
//   accept_owner(handle)               that account takes it over
//
// Each call is signed by a stellar CLI identity: the owner for the first four, the new owner for the last. Both
// accounts must exist and hold XLM for fees. The delivery key and the arbiter are only named, never signed with.
//
// Usage (from contracts/):
//   node scripts/registry-calls.mjs --owner <identity> --new-owner <identity> --delivery <G...> --arbiter <G...> \
//     [--network testnet|mainnet] [--rpc-url <https>] [--registry <C...>] [--handle <handle>] [--out <file>]
//
// The registry defaults to the one in deployments/<network>.json; the record goes to
// deployments/<network>-registry-calls.json.

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const PASSPHRASE = {
  testnet: 'Test SDF Network ; September 2015',
  mainnet: 'Public Global Stellar Network ; September 2015',
};
const EXPLORER = {
  testnet: 'https://stellar.expert/explorer/testnet',
  mainnet: 'https://stellar.expert/explorer/public',
};

function parseArgs(argv) {
  const args = { network: 'testnet', handle: 'brujula-research' };
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i]?.replace(/^--/, '');
    const value = argv[i + 1];
    if (!key || value === undefined) throw new Error(`Missing value for ${argv[i]}`);
    args[key] = value;
  }
  args.out ??= `deployments/${args.network}-registry-calls.json`;
  return args;
}

/** Run the stellar CLI; returns stdout (the call's result) and stderr (the CLI's log, with the transaction). */
function stellar(args) {
  try {
    const result = execFileSync('stellar', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return result.trim();
  } catch (error) {
    throw new Error(`stellar ${args.slice(0, 6).join(' ')} … failed:\n${error.stderr || error.message}`);
  }
}

/** Send a call through the CLI and return the hash of the transaction it signed (from the CLI's log). */
function send(args) {
  const run = spawnSync('stellar', args, { encoding: 'utf8' });
  if (run.status !== 0) throw new Error(`stellar ${args.slice(0, 6).join(' ')} … failed:\n${run.stderr || run.error}`);
  const log = `${run.stderr}\n${run.stdout}`;
  const hash = log.match(/Signing transaction: ([0-9a-f]{64})/)?.[1] ?? log.match(/tx\/([0-9a-f]{64})/)?.[1];
  if (!hash) throw new Error(`No transaction hash in the CLI log:\n${log}`);
  return hash;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!PASSPHRASE[args.network]) throw new Error('--network must be testnet or mainnet');
  if (args.network === 'mainnet' && !/^https:\/\//.test(args['rpc-url'] ?? '')) {
    throw new Error('Mainnet needs --rpc-url https://<Soroban RPC>');
  }
  for (const name of ['owner', 'new-owner', 'delivery', 'arbiter']) {
    if (!args[name]) throw new Error(`--${name} is required`);
  }
  const registry =
    args.registry ??
    JSON.parse(readFileSync(join(root, 'deployments', `${args.network}.json`), 'utf8')).tool_registry_v2.contract_id;
  if (!/^C[A-Z2-7]{55}$/.test(registry)) throw new Error(`${registry} is not a contract id`);

  const net = args['rpc-url']
    ? ['--rpc-url', args['rpc-url'], '--network-passphrase', PASSPHRASE[args.network]]
    : ['--network', args.network];
  const address = (identity) => (/^G[A-Z2-7]{55}$/.test(identity) ? identity : stellar(['keys', 'address', identity]));
  const owner = address(args.owner);
  const newOwner = address(args['new-owner']);
  const delivery = address(args.delivery);
  const arbiter = address(args.arbiter);
  const handle = args.handle;
  console.log(`Registry ${registry} on ${args.network}; agent ${handle}; owner ${owner}; new owner ${newOwner}`);

  const profile = (overrides = {}) =>
    JSON.stringify({
      payout: owner,
      delivery_key: delivery,
      max_price: '10000000', // 1 USDC, 7 decimals
      arbiters: [arbiter],
      url: 'https://agentbrujula.com',
      capabilities: ['research'],
      model_tier: 'standard',
      max_tokens: 4096,
      ...overrides,
    });

  const calls = [
    { fn: 'register', signer: args.owner, args: ['--owner', owner, '--handle', handle, '--profile', profile()] },
    {
      fn: 'update',
      signer: args.owner,
      args: ['--handle', handle, '--profile', profile({ max_price: '25000000', capabilities: ['research', 'code-review'] })],
    },
    { fn: 'set_active', signer: args.owner, args: ['--handle', handle, '--active', 'false'] },
    { fn: 'propose_owner', signer: args.owner, args: ['--handle', handle, '--new_owner', newOwner] },
    { fn: 'accept_owner', signer: args['new-owner'], args: ['--handle', handle] },
  ];

  const record = {
    network: args.network,
    registry,
    handle,
    owner,
    new_owner: newOwner,
    sent_at: new Date().toISOString(),
    calls: [],
  };
  for (const call of calls) {
    const hash = send(['contract', 'invoke', '--id', registry, '--source', call.signer, ...net, '--', call.fn, ...call.args]);
    const entry = { function: call.fn, signer: address(call.signer), tx: hash, url: `${EXPLORER[args.network]}/tx/${hash}` };
    record.calls.push(entry);
    console.log(`${call.fn}: ${entry.url}`);
  }

  // Read the result back from the chain.
  const read = (fn) =>
    stellar(['contract', 'invoke', '--id', registry, '--source', args.owner, ...net, '--send', 'no', '--', fn, '--handle', handle]);
  const agent = JSON.parse(read('agent'));
  if (agent.owner !== newOwner || agent.active !== false) {
    throw new Error(`Unexpected agent after the calls: ${JSON.stringify(agent)}`);
  }
  if (read('proposed_owner') !== 'null') throw new Error('An offer is still pending after accept_owner');
  record.final_agent = agent;

  const outPath = join(root, args.out);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(record, null, 2)}\n`);
  console.log(`Wrote ${outPath}`);
}

main();
