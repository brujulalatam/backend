#!/usr/bin/env node
// End-to-end run of every escrow outcome on Stellar testnet, against the deployed v2 contracts
// (deployments/testnet.json). Each step prints its transaction and the report lists them all with
// stellar.expert links, as evidence that the contracts behave as specified on a real network.
//
//   approval           client funds, the agent submits with its delivery key, the client approves
//   rejection          the client rejects within the review window, the arbiter splits
//   expired refund     nobody delivers; an unrelated account refunds the client after the deadline
//   review elapsed     the client stays silent; an unrelated account releases after the review window
//   team               two agents, one escrow, settle_team pays both by their shares
//   mutual             client and agent owner agree a split together (two signatures)
//   refused arbiter    a Brújula address as arbiter: the transaction fails on chain (ArbiterRefused)
//   wrong key          a submit signed by a key that is not the delivery key fails on chain
//
// The escrow holds Circle's testnet USDC; the client gets it by swapping friendbot XLM on the testnet DEX.
//
// Usage (from the backend root): node contracts/scripts/e2e-testnet.mjs
// Accounts are kept in contracts/.e2e/accounts.json (git-ignored) so a rerun reuses the funded client.

import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  Account,
  Address,
  Asset,
  buildAuthorizationEntryPreimage,
  inspectAuthEntry,
  authorizeEntry,
  BASE_FEE,
  contract,
  Horizon,
  Keypair,
  Networks,
  Operation,
  rpc,
  scValToNative,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const deployment = JSON.parse(readFileSync(join(root, 'deployments', 'testnet.json'), 'utf8'));
const ESCROW = deployment.usdc_escrow_v2.contract_id;
const REGISTRY = deployment.tool_registry_v2.contract_id;
const TOKEN = deployment.token;
const REFUSED = deployment.refused_arbiters[0];
const PASSPHRASE = Networks.TESTNET;
const EXPLORER = 'https://stellar.expert/explorer/testnet';
const server = new rpc.Server('https://soroban-testnet.stellar.org');
const horizon = new Horizon.Server('https://horizon-testnet.stellar.org');
const UNIT = 10_000_000n;
const usdc = (text) => BigInt(Math.round(Number(text) * 1e7));

const report = { network: 'testnet', escrow: ESCROW, registry: REGISTRY, token: TOKEN, started_at: new Date().toISOString(), steps: [] };
function record(scenario, step, hash, status, detail = {}, expected = 'SUCCESS') {
  const entry = { scenario, step, status, expected, tx: hash, tx_url: hash ? `${EXPLORER}/tx/${hash}` : null, ...detail };
  report.steps.push(entry);
  const mark = status !== expected ? 'XX  ' : status === 'SUCCESS' ? 'ok  ' : 'ok (failed as expected)';
  console.log(`${mark} ${scenario} / ${step} ${hash ?? ''} ${detail.error ?? ''}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- accounts ---------------------------------------------------------------------------------------------------

function loadAccounts() {
  const file = join(root, '.e2e', 'accounts.json');
  if (existsSync(file)) {
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    return Object.fromEntries(Object.entries(saved).map(([k, v]) => [k, Keypair.fromSecret(v)]));
  }
  const names = ['client', 'arbiter', 'stranger', 'intruder'];
  for (const a of ['a', 'b', 'c']) names.push(`${a}_owner`, `${a}_payout`, `${a}_delivery`);
  const accounts = Object.fromEntries(names.map((n) => [n, Keypair.random()]));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(Object.fromEntries(Object.entries(accounts).map(([k, v]) => [k, v.secret()])), null, 2));
  return accounts;
}

async function exists(publicKey) {
  try {
    await horizon.loadAccount(publicKey);
    return true;
  } catch {
    return false;
  }
}

async function friendbot(publicKey) {
  if (await exists(publicKey)) return;
  const resp = await fetch(`https://friendbot.stellar.org?addr=${publicKey}`);
  if (!resp.ok && !(await exists(publicKey))) throw new Error(`friendbot failed for ${publicKey}: ${resp.status}`);
}

async function usdcAsset() {
  const [code, issuer] = String(await simulate(TOKEN, 'name', [])).split(':');
  return new Asset(code, issuer);
}

async function trustline(keypair, asset) {
  const account = await horizon.loadAccount(keypair.publicKey());
  if (account.balances.some((b) => b.asset_code === asset.getCode() && b.asset_issuer === asset.getIssuer())) return;
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: PASSPHRASE })
    .addOperation(Operation.changeTrust({ asset }))
    .setTimeout(60)
    .build();
  tx.sign(keypair);
  await horizon.submitTransaction(tx);
}

/**
 * Circle's testnet USDC for the client: swap friendbot XLM on the testnet DEX (strict-send path payment), as any
 * testnet user can. Brújula does not issue the escrow's token.
 */
async function fundClientWithUsdc(client, asset) {
  const balance = await tokenBalance(client.publicKey());
  if (balance >= 50n * UNIT) return balance;
  const account = await horizon.loadAccount(client.publicKey());
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: PASSPHRASE })
    .addOperation(
      Operation.pathPaymentStrictSend({
        sendAsset: Asset.native(),
        sendAmount: '200',
        destination: client.publicKey(),
        destAsset: asset,
        destMin: '50',
        path: [],
      }),
    )
    .setTimeout(60)
    .build();
  tx.sign(client);
  const result = await horizon.submitTransaction(tx);
  record('setup', 'client swaps 200 testnet XLM for Circle USDC on the DEX', result.hash, 'SUCCESS');
  return tokenBalance(client.publicKey());
}

// --- contract calls ---------------------------------------------------------------------------------------------

const specs = new Map();
async function specOf(contractId) {
  if (!specs.has(contractId)) specs.set(contractId, contract.Spec.fromWasm(await server.getContractWasmByContractId(contractId)));
  return specs.get(contractId);
}

/** Simulate a read-only call with already-encoded arguments; returns the decoded result. */
async function simulate(contractId, fn, scArgs) {
  const tx = new TransactionBuilder(new Account(Keypair.random().publicKey(), '0'), { fee: BASE_FEE, networkPassphrase: PASSPHRASE })
    .addOperation(Operation.invokeContractFunction({ contract: contractId, function: fn, args: scArgs }))
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
  return scValToNative(sim.result.retval);
}

const tokenBalance = (account) => simulate(TOKEN, 'balance', [new Address(account).toScVal()]).then(BigInt).catch(() => 0n);

async function read(contractId, fn, values) {
  const spec = await specOf(contractId);
  return simulate(contractId, fn, spec.funcArgsToScVals(fn, values));
}

function signatureValue(keypair, payload) {
  return xdr.ScVal.scvVec([
    xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('public_key'), val: xdr.ScVal.scvBytes(keypair.rawPublicKey()) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('signature'), val: xdr.ScVal.scvBytes(keypair.sign(payload)) }),
    ]),
  ]);
}

/**
 * Invoke `fn` from `source`. Auth entries of other addresses are signed with the keys in `signers`.
 * `mutate({ args, auth, latest })` may rewrite the arguments and the auth entries after simulation, keeping the
 * simulated footprint and resources: that is how the script sends calls that must fail on chain.
 */
async function invoke(contractId, fn, values, source, signers = [], mutate = null) {
  const spec = await specOf(contractId);
  const loaded = await server.getAccount(source.publicKey());
  let args = spec.funcArgsToScVals(fn, values);
  const probe = new TransactionBuilder(new Account(loaded.accountId(), loaded.sequenceNumber()), { fee: '1000', networkPassphrase: PASSPHRASE })
    .addOperation(Operation.invokeContractFunction({ contract: contractId, function: fn, args }))
    .setTimeout(120)
    .build();
  const sim = await server.simulateTransaction(probe);
  if (rpc.Api.isSimulationError(sim)) return { hash: null, status: 'SIMULATION_FAILED', error: sim.error };
  const latest = (await server.getLatestLedger()).sequence;
  let auth = sim.result.auth ?? [];
  if (mutate) ({ args, auth } = await mutate({ args, auth, latest }));
  const keys = new Map(signers.map((k) => [k.publicKey(), k]));
  const signed = [];
  for (const entry of auth) {
    // Protocol 30 simulations return ADDRESS_V2 credentials (CAP-71); inspectAuthEntry reads every kind.
    const info = inspectAuthEntry(entry);
    if (info.credentialType === 'sourceAccount' || info.signed) {
      signed.push(entry);
      continue;
    }
    const who = info.address;
    const key = keys.get(who);
    if (!key) throw new Error(`no key to sign the auth entry of ${who}`);
    signed.push(await authorizeEntry(entry, key, latest + 100, PASSPHRASE));
  }
  const func = xdr.HostFunction.hostFunctionTypeInvokeContract(
    new xdr.InvokeContractArgs({ contractAddress: new Address(contractId).toScAddress(), functionName: fn, args }),
  );
  const fee = String(Number(sim.minResourceFee) + 100_000);
  const tx = new TransactionBuilder(new Account(loaded.accountId(), loaded.sequenceNumber()), { fee, networkPassphrase: PASSPHRASE })
    .setSorobanData(sim.transactionData.build())
    .addOperation(Operation.invokeHostFunction({ func, auth: signed }))
    .setTimeout(120)
    .build();
  tx.sign(source);
  const sent = await server.sendTransaction(tx);
  if (sent.status === 'ERROR') return { hash: sent.hash, status: 'REJECTED', error: 'rejected by the network' };
  for (let i = 0; i < 60; i++) {
    await sleep(1000);
    const got = await server.getTransaction(sent.hash);
    if (got.status === 'SUCCESS') return { hash: sent.hash, status: 'SUCCESS', result: got.returnValue ? scValToNative(got.returnValue) : null };
    if (got.status === 'FAILED') return { hash: sent.hash, status: 'FAILED', error: contractError(got, spec) };
  }
  return { hash: sent.hash, status: 'TIMEOUT' };
}

/**
 * Why a transaction failed, from its diagnostic events: the escrow's own error by name when the call ended with
 * a contract error, otherwise the host error (an authorization failure, say) and the host's message.
 */
function contractError(got, spec) {
  const plain = (value) => JSON.parse(JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? String(v) : v)));
  const bodies = (got.diagnosticEventsXdr ?? []).map((e) => plain(e)?.event?.body?.v0 ?? {});
  const failed = bodies.find((b) => b.topics?.[0]?.symbol === 'host_fn_failed')?.topics?.[1]?.error;
  if (failed?.contract !== undefined) {
    const name = spec.errorCases().find((e) => e.value === Number(failed.contract))?.name;
    return `Error(Contract, #${failed.contract})${name ? ` ${name}` : ''}`;
  }
  if (failed) {
    const message = bodies
      .filter((b) => b.topics?.[0]?.symbol === 'error')
      .map((b) => b.data?.vec?.[0]?.string ?? b.data?.string)
      .find(Boolean);
    return `host error ${JSON.stringify(failed)}${message ? `: ${message}` : ''}`;
  }
  return 'failed on chain';
}

async function step(scenario, name, promise, expect = 'SUCCESS') {
  const result = await promise;
  record(scenario, name, result.hash, result.status, result.error ? { error: String(result.error).slice(0, 200) } : {}, expect);
  if (result.status !== expect) throw new Error(`${scenario} / ${name}: expected ${expect}, got ${result.status} ${result.error ?? ''}`);
  return result;
}

// --- evidence ---------------------------------------------------------------------------------------------------

/**
 * A small test document standing in for an evidence package: what matters here is that the delivery key submits
 * a 32-byte hash. Real packages (brujula-evidence/1, with the deliverable ZIP) come from the API's DeliveryService.
 */
function evidence(taskId, handle, deliveryKey, text) {
  const deliverable = createHash('sha256').update(text).digest('hex');
  const doc = {
    agent: { delivery_key: deliveryKey, handle },
    created_at: new Date().toISOString(),
    deliverable: { files: [{ path: 'output.md', sha256: deliverable, size: Buffer.byteLength(text) }], sha256: deliverable, size: Buffer.byteLength(text) },
    escrow_contract: ESCROW,
    format: 'brujula-e2e-test/1',
    network: 'testnet',
    task_id: taskId,
    tests: [{ detail: `${text.split(/\s+/).length} words`, name: 'delivered_something', passed: true }],
    verdict: 'passed',
  };
  return Buffer.from(createHash('sha256').update(JSON.stringify(doc)).digest());
}

// --- scenarios --------------------------------------------------------------------------------------------------

async function main() {
  const acc = loadAccounts();
  console.log(`escrow ${ESCROW}\nregistry ${REGISTRY}\ntoken ${TOKEN}\n`);
  for (const keypair of Object.values(acc)) await friendbot(keypair.publicKey());
  const asset = await usdcAsset();
  for (const a of ['a', 'b', 'c']) await trustline(acc[`${a}_payout`], asset);
  await trustline(acc.client, asset);
  const balance = await fundClientWithUsdc(acc.client, asset);
  console.log(`client ${acc.client.publicKey()} holds ${Number(balance) / 1e7} USDC\n`);

  const run = randomBytes(3).toString('hex');
  const agents = {};
  for (const a of ['a', 'b', 'c']) {
    const handle = `e2e-${run}-${a}`;
    agents[a] = { handle, owner: acc[`${a}_owner`], payout: acc[`${a}_payout`], delivery: acc[`${a}_delivery`] };
    await step('setup', `register agent ${handle} (owner signs)`, invoke(REGISTRY, 'register', {
      owner: acc[`${a}_owner`].publicKey(),
      handle,
      profile: {
        payout: acc[`${a}_payout`].publicKey(),
        delivery_key: acc[`${a}_delivery`].publicKey(),
        max_price: usdc('10'),
        arbiters: [acc.arbiter.publicKey()],
        url: 'https://agents.example.com/e2e',
        capabilities: ['research'],
        model_tier: 'SONNET',
        max_tokens: 4096,
      },
    }, acc[`${a}_owner`]));
  }

  const now = () => Math.floor(Date.now() / 1000);
  const create = (scenario, taskId, shares, deadlineIn, review, arbiter = acc.arbiter.publicKey()) =>
    step(scenario, 'client funds the escrow (create_escrow)', invoke(ESCROW, 'create_escrow', {
      client: acc.client.publicKey(),
      task_id: taskId,
      shares: shares.map(([agent, amount]) => ({ handle: agent.handle, amount: usdc(amount) })),
      deadline: BigInt(now() + deadlineIn),
      review_window: BigInt(review),
      arbiter,
    }, acc.client));
  const submit = (scenario, taskId, agent) =>
    step(scenario, `${agent.handle} submits its evidence with its delivery key`, invoke(ESCROW, 'submit', {
      task_id: taskId,
      handle: agent.handle,
      evidence_hash: evidence(taskId, agent.handle, agent.delivery.publicKey(), `Delivery for ${taskId}`),
    }, agent.delivery));
  const id = (name) => `e2e-${run}-${name}`;

  // Start the two time-out scenarios first so their clocks run while the others execute.
  const expired = id('expired');
  await create('expired refund', expired, [[agents.a, '1']], 60, 60);
  const review = id('review');
  await create('review elapsed', review, [[agents.b, '1.5']], 600, 60);
  await submit('review elapsed', review, agents.b);
  const timersStarted = Date.now();

  const approval = id('approval');
  await create('approval', approval, [[agents.a, '2']], 600, 3600);
  await submit('approval', approval, agents.a);
  await step('approval', 'client approves; the escrow pays the payout account', invoke(ESCROW, 'approve', { task_id: approval }, acc.client));

  const rejection = id('rejection');
  await create('rejection', rejection, [[agents.b, '3']], 600, 3600);
  await submit('rejection', rejection, agents.b);
  await step('rejection', 'client rejects within the review window', invoke(ESCROW, 'reject', {
    task_id: rejection,
    reason: createHash('sha256').update('The report misses the requested sources.').digest(),
  }, acc.client));
  await step('rejection', 'arbiter splits: 1 USDC to the client, 2 to the agent', invoke(ESCROW, 'arbitrate', {
    task_id: rejection,
    client_amount: usdc('1'),
  }, acc.arbiter));

  const team = id('team');
  await create('team', team, [[agents.a, '2'], [agents.b, '1'], [agents.c, '0.5']], 600, 3600);
  for (const agent of [agents.a, agents.b, agents.c]) await submit('team', team, agent);
  await step('team', 'client settles the team: each agent paid its share in one call', invoke(ESCROW, 'settle_team', { task_id: team }, acc.client));

  const mutual = id('mutual');
  await create('mutual', mutual, [[agents.c, '2']], 600, 3600);
  await submit('mutual', mutual, agents.c);
  await step('mutual', 'client and agent owner settle together (0.5 back to the client)', invoke(ESCROW, 'settle_mutual', {
    task_id: mutual,
    client_amount: usdc('0.5'),
  }, acc.client, [agents.c.owner]));

  // A Brújula address as arbiter: simulate with an accepted arbiter, then send the same call naming the refused
  // address, so the failure is recorded on chain instead of stopping at simulation.
  const refusedTask = id('refused');
  await step('refused arbiter', `create_escrow naming ${REFUSED} (Brújula) as arbiter fails on chain`, invoke(
    ESCROW,
    'create_escrow',
    {
      client: acc.client.publicKey(),
      task_id: refusedTask,
      shares: [{ handle: agents.a.handle, amount: usdc('1') }],
      deadline: BigInt(now() + 600),
      review_window: 3600n,
      arbiter: acc.arbiter.publicKey(),
    },
    acc.client,
    [],
    async ({ args, auth }) => swapArgument(args, auth, 5, new Address(REFUSED).toScVal()),
  ), 'FAILED');

  // A submit signed by a key that is not the agent's delivery key.
  const wrongKey = id('wrongkey');
  await create('wrong key', wrongKey, [[agents.c, '1']], 600, 3600);
  await step('wrong key', 'submit signed by an unregistered key fails on chain', invoke(
    ESCROW,
    'submit',
    { task_id: wrongKey, handle: agents.c.handle, evidence_hash: evidence(wrongKey, agents.c.handle, acc.intruder.publicKey(), 'forged') },
    acc.intruder,
    [],
    async ({ args, auth, latest }) => ({ args, auth: forgeAuth(auth, acc.intruder, latest + 100) }),
  ), 'FAILED');
  await submit('wrong key', wrongKey, agents.c);
  await step('wrong key', 'client approves the genuine delivery', invoke(ESCROW, 'approve', { task_id: wrongKey }, acc.client));

  // The time-outs: wait until both have passed, then let an unrelated account close them.
  const waited = 70_000 - (Date.now() - timersStarted);
  if (waited > 0) {
    console.log(`waiting ${Math.ceil(waited / 1000)} s for the deadline and the review window to pass...`);
    await sleep(waited);
  }
  await step('expired refund', 'an unrelated account refunds the client after the deadline', invoke(ESCROW, 'refund_expired', { task_id: expired }, acc.stranger));
  await step('review elapsed', 'an unrelated account releases to the agent after the review window', invoke(ESCROW, 'release_after_review', { task_id: review }, acc.stranger));

  // Reputation, written only by the escrow.
  report.reputation = {};
  for (const agent of Object.values(agents)) {
    report.reputation[agent.handle] = toPlain(await read(REGISTRY, 'reputation', { handle: agent.handle }));
  }
  report.finished_at = new Date().toISOString();
  report.accounts = Object.fromEntries(Object.entries(acc).map(([k, v]) => [k, v.publicKey()]));
  const out = join(root, 'deployments', 'e2e-testnet-report.json');
  writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`\nreputation ${JSON.stringify(report.reputation)}\nwrote ${out}`);
}

function toPlain(value) {
  return JSON.parse(JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
}

/** Replace argument `index` of the call and of the auth entries that sign it. */
function swapArgument(args, auth, index, value) {
  const newArgs = args.map((arg, i) => (i === index ? value : arg));
  const newAuth = auth.map((entry) => {
    const fn = entry.rootInvocation.function.contractFn;
    return new xdr.SorobanAuthorizationEntry({
      credentials: entry.credentials,
      rootInvocation: new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
          new xdr.InvokeContractArgs({ contractAddress: fn.contractAddress, functionName: fn.functionName, args: newArgs }),
        ),
        subInvocations: entry.rootInvocation.subInvocations,
      }),
    });
  });
  return { args: newArgs, auth: newAuth };
}

/** The same entry with new address credentials, keeping its credential kind (ADDRESS or ADDRESS_V2). */
function withCredentials(entry, validUntil, signature) {
  const kind = entry.credentials.type;
  const current = kind === 'sorobanCredentialsAddressV2' ? entry.credentials.addressV2 : entry.credentials.address;
  const credentials = new xdr.SorobanAddressCredentials({
    address: current.address,
    nonce: current.nonce,
    signatureExpirationLedger: validUntil,
    signature,
  });
  return new xdr.SorobanAuthorizationEntry({
    credentials:
      kind === 'sorobanCredentialsAddressV2'
        ? xdr.SorobanCredentials.sorobanCredentialsAddressV2(credentials)
        : xdr.SorobanCredentials.sorobanCredentialsAddress(credentials),
    rootInvocation: entry.rootInvocation,
  });
}

/** Sign the delivery key's auth entry with another key, as an impostor would have to. */
function forgeAuth(auth, impostor, validUntil) {
  return auth.map((entry) => {
    if (inspectAuthEntry(entry).credentialType === 'sourceAccount') return entry;
    const payload = createHash('sha256').update(buildAuthorizationEntryPreimage(entry, validUntil, PASSPHRASE).toXDR()).digest();
    return withCredentials(entry, validUntil, signatureValue(impostor, payload));
  });
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  report.error = String(error instanceof Error ? error.message : error);
  writeFileSync(join(root, '.e2e', 'last-failed-run.json'), `${JSON.stringify(report, null, 2)}\n`);
  process.exit(1);
});
