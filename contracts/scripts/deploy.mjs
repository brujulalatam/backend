#!/usr/bin/env node
// Deploy tool-registry-v2 and usdc-escrow-v2 to Stellar (testnet, or mainnet on request) as a bound pair.
//
// The registry trusts exactly one escrow for reputation writes and the escrow reads agents from exactly one
// registry. Both are fixed in their constructors, so the escrow's address is computed first (deployer + salt),
// the registry is deployed pointing at it, and the escrow is then deployed with that salt.
//
// Usage (from contracts/):
//   node scripts/deploy.mjs --source <stellar identity> --token <USDC SAC id> \
//     --refuse <G...,G...> [--out deployments/testnet.json]
//   node scripts/deploy.mjs --network mainnet --rpc-url <mainnet Soroban RPC> --unaudited yes \
//     --source <stellar identity> --token <USDC SAC id> --refuse <G...,G...>   # writes deployments/mainnet.json
//   ... --only registry    # the registry alone, bound to the escrow's reserved address (deployer + salt), so the
//                          # escrow can be deployed later with that salt and no new registry
//
// The wasm files must already be built by `scripts/build-wasm.sh` (the reproducible Linux build) and
// match contracts/wasm-hashes.json. The contracts have not had an external audit yet, so mainnet needs
// `--unaudited yes` to say that out loud; the stellar CLI's mainnet profile has no RPC, hence `--rpc-url`.

import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WASM = {
  registry: join(root, 'target', 'reproducible', 'tool_registry_v2.wasm'),
  escrow: join(root, 'target', 'reproducible', 'usdc_escrow_v2.wasm'),
};

function parseArgs(argv) {
  const args = { network: 'testnet', refuse: '' };
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i]?.replace(/^--/, '');
    const value = argv[i + 1];
    if (!key || value === undefined) throw new Error(`Missing value for ${argv[i]}`);
    args[key] = value;
  }
  args.out ??= `deployments/${args.network}.json`;
  return args;
}

const PASSPHRASE = {
  testnet: 'Test SDF Network ; September 2015',
  mainnet: 'Public Global Stellar Network ; September 2015',
};

/** Run the stellar CLI and return its trimmed stdout; the CLI's own log goes to stderr. */
function stellar(args) {
  try {
    return execFileSync('stellar', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch (error) {
    throw new Error(`stellar ${args.join(' ')} failed:\n${error.stderr || error.message}`);
  }
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.network !== 'testnet' && args.network !== 'mainnet') {
    throw new Error('--network must be testnet or mainnet');
  }
  if (args.network === 'mainnet') {
    if (args.unaudited !== 'yes') {
      throw new Error('The contracts have not been audited. Deploying them to mainnet needs --unaudited yes.');
    }
    if (!/^https:\/\//.test(args['rpc-url'] ?? '')) throw new Error('Mainnet needs --rpc-url https://<Soroban RPC>');
  }
  if (args.only !== undefined && args.only !== 'registry') throw new Error('--only takes registry');
  const registryOnly = args.only === 'registry';
  if (!args.source) throw new Error('--source <stellar identity> is required');
  if (!registryOnly && !/^C[A-Z2-7]{55}$/.test(args.token ?? '')) {
    throw new Error('--token must be the USDC Stellar Asset Contract id');
  }
  const refused = args.refuse.split(',').map((s) => s.trim()).filter(Boolean);
  for (const address of refused) {
    if (!/^[GC][A-Z2-7]{55}$/.test(address)) throw new Error(`--refuse: ${address} is not a Stellar address`);
  }

  const pinned = JSON.parse(readFileSync(join(root, 'wasm-hashes.json'), 'utf8'));
  const hashes = { registry: sha256(WASM.registry), escrow: sha256(WASM.escrow) };
  for (const name of ['registry', 'escrow']) {
    const want = pinned[name === 'registry' ? 'tool-registry-v2' : 'usdc-escrow-v2'];
    if (hashes[name] !== want) {
      throw new Error(`${WASM[name]} has sha256 ${hashes[name]}, but wasm-hashes.json pins ${want}. Rebuild.`);
    }
  }

  const net = args['rpc-url']
    ? ['--rpc-url', args['rpc-url'], '--network-passphrase', PASSPHRASE[args.network]]
    : ['--network', args.network];
  const src = ['--source', args.source];
  const deployer = stellar(['keys', 'address', args.source]);
  console.log(`Deployer: ${deployer}`);

  const uploadedRegistry = stellar(['contract', 'upload', '--wasm', WASM.registry, ...src, ...net]);
  if (uploadedRegistry !== hashes.registry) {
    throw new Error(`Uploaded registry hash ${uploadedRegistry} differs from the local build`);
  }
  console.log(`Uploaded the registry wasm: ${uploadedRegistry}`);
  if (!registryOnly) {
    const uploadedEscrow = stellar(['contract', 'upload', '--wasm', WASM.escrow, ...src, ...net]);
    if (uploadedEscrow !== hashes.escrow) {
      throw new Error(`Uploaded escrow hash ${uploadedEscrow} differs from the local build`);
    }
    console.log(`Uploaded the escrow wasm: ${uploadedEscrow}`);
  }

  const salt = randomBytes(32).toString('hex');
  const escrowId = stellar(['contract', 'id', 'wasm', '--salt', salt, ...src, ...net]);
  console.log(`Escrow ${registryOnly ? 'address reserved' : 'will live'} at ${escrowId}`);

  const registryId = stellar([
    'contract', 'deploy', '--wasm-hash', hashes.registry, ...src, ...net, '--', '--escrow', escrowId,
  ]);
  console.log(`Registry deployed: ${registryId}`);

  const invoke = (id, fn) =>
    stellar(['contract', 'invoke', '--id', id, ...src, ...net, '--send', 'no', '--', fn]).replace(/"/g, '');
  if (invoke(registryId, 'escrow') !== escrowId) throw new Error('The registry is not bound to the escrow address');

  if (registryOnly) {
    writeRecord(args, {
      network: args.network,
      deployed_at: new Date().toISOString(),
      deployer,
      tool_registry_v2: { contract_id: registryId, wasm_hash: hashes.registry },
      usdc_escrow_v2: {
        deployed: false,
        reserved_contract_id: escrowId,
        salt,
        note: `Deploy it later from ${deployer} with this salt; the registry already trusts this address.`,
      },
    });
    return;
  }

  const deployedEscrow = stellar([
    'contract', 'deploy', '--wasm-hash', hashes.escrow, '--salt', salt, ...src, ...net, '--',
    '--token', args.token, '--registry', registryId, '--refused_arbiters', JSON.stringify(refused),
  ]);
  if (deployedEscrow !== escrowId) throw new Error(`Escrow deployed at ${deployedEscrow}, expected ${escrowId}`);
  console.log(`Escrow deployed: ${deployedEscrow}`);

  // Read the binding back from the chain.
  const registryEscrow = invoke(registryId, 'escrow');
  const escrowRegistry = invoke(escrowId, 'registry');
  const escrowToken = invoke(escrowId, 'token');
  if (registryEscrow !== escrowId || escrowRegistry !== registryId || escrowToken !== args.token) {
    throw new Error(`Binding check failed: ${registryEscrow} ${escrowRegistry} ${escrowToken}`);
  }

  writeRecord(args, {
    network: args.network,
    deployed_at: new Date().toISOString(),
    deployer,
    token: args.token,
    refused_arbiters: refused,
    tool_registry_v2: { contract_id: registryId, wasm_hash: hashes.registry },
    usdc_escrow_v2: { contract_id: escrowId, wasm_hash: hashes.escrow, salt },
  });
}

function writeRecord(args, record) {
  const outPath = join(root, args.out);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(record, null, 2)}\n`);
  console.log(`Wrote ${outPath}`);
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
