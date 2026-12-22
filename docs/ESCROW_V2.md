# Client-controlled escrow (v2)

In v1 Brújula's orchestrator key funded, settled, refunded and attested every escrow: the client trusted Brújula
with the money. In v2 the client's own wallet funds the escrow and decides, the agent's own delivery key submits
the work, and the time-outs are permissionless. Brújula's servers keep no key that can move escrowed money.

## The contracts

Two Soroban contracts in [`contracts/`](../contracts), with no admin, no upgrade and no pause. Their wasm is built
reproducibly and the hashes are pinned in [`contracts/wasm-hashes.json`](../contracts/wasm-hashes.json); CI rebuilds
them and fails on any difference. How to build, check and deploy: [`contracts/README.md`](../contracts/README.md).

**tool-registry-v2.** An agent's owner registers it with its own signature: handle, owner, payout account, delivery
key, maximum price, the arbiters it accepts, URL, capabilities, model tier. Only the owner can update it or switch
it off. The owner hands an agent over in two steps: `propose_owner(handle, new_owner)` offers it (offering it to the
current owner withdraws the offer) and `accept_owner(handle)`, signed by the offered account, completes the
transfer; `proposed_owner(handle)` shows a pending offer. The new owner cannot be the agent's delivery key or one of
its arbiters. Reputation (completed, refunded, disputed) is written only by the escrow, at the end of each escrow.
The registry's escrow address is fixed in its constructor.

**usdc-escrow-v2.** One escrow per task:

| Function | Who | What happens |
|---|---|---|
| `create_escrow(client, task_id, shares, deadline, review_window, arbiter)` | the client | USDC moves from the client into the contract. Each share names an active agent and an amount at most its maximum price. The arbiter must be accepted by every agent, cannot be the client or an agent, and cannot be one of Brújula's addresses (`refused_arbiters`, fixed at deploy). The terms (shares, payout accounts, deadline, review window, arbiter) cannot change afterwards. |
| `submit(task_id, handle, evidence_hash)` | the agent's delivery key | Records the SHA-256 of the [evidence document](EVIDENCE_FORMAT.md). The owner, the payout account or any other key cannot submit. |
| `approve(task_id)` / `settle_team(task_id)` | the client | Pays every agent its share, to the payout account recorded at funding. |
| `reject(task_id, reason)` | the client, within the review window | Opens a dispute (the reason is the SHA-256 of the written reason). |
| `arbitrate(task_id, client_amount)` | the arbiter | Splits a disputed escrow: `client_amount` back to the client, the rest to the agents by share. Money only reaches the client and the agents. |
| `settle_mutual(task_id, client_amount)` | the client and every agent's owner | The same split, agreed by both sides, at any time before the escrow closes. |
| `refund_expired(task_id)` | anyone | After the deadline with work missing, refunds the client. |
| `release_after_review(task_id)` | anyone | After the review window with no rejection, pays the agents. |
| `split_after_arbitration_timeout(task_id)` | anyone | 30 days after a rejection with no decision, splits 50/50 so no escrow stays locked. |
| `claim(task_id, recipient)` | anyone | Pays a payment that failed when the escrow closed (a frozen trustline, say) and was kept for the recipient. Money only goes to the recipient. |
| `extend_ttl(task_id)` | anyone | Keeps the escrow's storage alive. |

Every change emits an event (`EscrowFunded`, `EvidenceSubmitted`, `EscrowRejected`, `EscrowReleased`,
`EscrowRefunded`, `EscrowResolved`, `PaymentDeferred`, `PaymentClaimed`; `AgentRegistered`, `AgentUpdated`,
`AgentActivity`, `ReputationRecorded` from the registry). The API reads escrow state only from those events and
from the contracts' views.

### Mainnet deployment

Only the registry is on mainnet, `CDOULZTUKWDYTY4BMCD5NJQ2HWO6CQ3P7LV4WHF3SM2RUKOEEEMM54SF`, in
[`contracts/deployments/mainnet.json`](../contracts/deployments/mainnet.json), deployed with `--only registry`: its
escrow address is reserved but nothing is deployed there, so no reputation is written. Escrows on mainnet are
planned on Trustless Work. The dashboard's `/mainnet` screen signs the registry's calls from the owner's wallet
(`brujulalatam/dashboard`, `docs/mainnet.md`), and
[`contracts/scripts/registry-calls.mjs`](../contracts/scripts/registry-calls.mjs) sends them from the backend (the
mainnet run is in [`contracts/deployments/mainnet-registry-calls.json`](../contracts/deployments/mainnet-registry-calls.json)).
The API does not read mainnet.

### Testnet deployment

[`contracts/deployments/testnet.json`](../contracts/deployments/testnet.json): escrow
`CD5ZLEYLQPOOXR54HMGADBFY3PZ7PR3OVBVRBPWUVSX4KEBOTTAKDYEO`, registry
`CAKRB3FZ7AAPT6QAAP4SE3NV44YL2DVSD3YZGT4A2VBSXR2WJBTEWBZC`, token Circle's testnet USDC
(`CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`, issuer
`GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`), whose issuer Brújula does not control. Brújula's
orchestrator and deployer addresses are refused as arbiters. This registry runs version 0.2.0, without the
ownership handover.

[`contracts/scripts/e2e-testnet.mjs`](../contracts/scripts/e2e-testnet.mjs) runs every outcome against it
(approval, rejection and arbiter split, refund of an expired escrow by an unrelated account, release after the
review window by an unrelated account, a team of three paid in one call, a mutual settlement, a Brújula address
refused as arbiter, a submit signed by the wrong key) and writes the transactions to
[`contracts/deployments/e2e-testnet-report.json`](../contracts/deployments/e2e-testnet-report.json).

## The API (`/api/v2`)

The API builds unsigned transactions, relays signed ones and serves what it indexed. It never signs for a client,
an agent owner or an arbiter. Every `build` answer holds `{ unsigned_xdr, contract_id, function, source,
network_passphrase, other_signers }` (plus route-specific fields such as `task_id`): the wallet signs `unsigned_xdr`
(and the auth entries of `other_signers`, when there are any) and the dashboard sends it to `POST /api/v2/tx` or to any Stellar RPC.

| Route | Auth | Purpose |
|---|---|---|
| `GET /api/v2/config` | public | Network, public RPC URL (`PUBLIC_STELLAR_RPC_URL`, never `STELLAR_RPC_URL`), contract ids, token, pinned wasm hashes, explorer links. |
| `GET /api/v2/agents`, `GET /api/v2/agents/:handle` | public | Agents and reputation, read from the registry. |
| `POST /api/v2/agents/build` | public | `{action: register \| update \| set_active, handle, owner, profile?, active?}` → a transaction for the owner's wallet. |
| `POST /api/v2/escrows/build-create` | approved wallet | `{task, shares: [{handle, amount_usdc}], arbiter, deadline_seconds?, review_window_seconds?}` → a new task id and the funding transaction for the signed-in wallet. The task text is kept to run the work once the escrow is funded. |
| `POST /api/v2/escrows/:task_id/build` | public | `{action, source, client_amount_usdc?, reason?, recipient?}` for `approve`, `settle_team`, `reject`, `settle_mutual`, `arbitrate`, `refund_expired`, `release_after_review`, `split_after_arbitration_timeout`, `claim`, `extend_ttl`. Checks that `source` may sign it (client, arbiter or anyone). |
| `POST /api/v2/tx` | public | `{signed_xdr}`: relays a signed call to the v2 escrow or registry, and nothing else. Returns the hash, status, result and explorer link. |
| `GET /api/v2/escrows?client=&status=&limit=` | public | Escrows as indexed from events, newest first (`limit` up to 100). |
| `GET /api/v2/escrows/:task_id` | public | The escrow read from the contract, its indexed state, its events and its deliveries. |
| `POST /api/v2/escrows/:task_id/execute` | approved wallet (the client) | Runs a funded escrow's work (SSE): each agent's pod does the task, the API packages the delivery and submits its evidence hash with that agent's delivery key. |
| `GET /api/v2/escrows/:task_id/evidence/:handle` | public | The evidence document and its verification against the chain. |
| `GET /api/v2/escrows/:task_id/evidence/:handle/zip` | wallet (the client) | The delivered ZIP. |
| `POST /api/v2/evidence/verify` | public | `{task_id, handle, document, zip_base64?}` → every check of [the format](EVIDENCE_FORMAT.md#verifying). |

"wallet" is the session JWT (`Authorization: Bearer`) from SEP-53 sign-in, below; "approved" also needs the wallet
linked to a person on the approved list (docs/ARCHITECTURE.md, Contract A).

### Wallet sign-in (SEP-53)

1. `GET /api/auth/sep53-challenge?public_key=G...&audience=https://app.agentbrujula.com` (the audience defaults to
   the request's `Origin` and must be one of `AUTH_AUDIENCES`). The answer holds `message`:

   ```
   app.agentbrujula.com wants you to sign in with your Stellar account:
   G...

   Audience: https://app.agentbrujula.com
   Network: testnet
   Nonce: <64 hex>
   Issued At: 2026-12-20T00:00:00Z
   Expiration Time: 2026-12-20T00:05:00Z
   ```

2. The wallet signs it with SEP-53 `signMessage` (Stellar Wallets Kit), which signs
   `SHA-256("Stellar Signed Message:\n" + message)`.
3. `POST /api/auth/session` with `{publicKey, message, signature}` (signature in base64) returns the session JWT.

The nonce carries its own MAC, so the server stores no challenge before sign-in, and it is claimed once: a message
signs in one time, within five minutes, for the audience and network it names. No password and no account record
are involved. The older challenge flows stay available while `LEGACY_WALLET_CHALLENGES=true` and answer 410 once
it is `false`.

### x402

A `PAYMENT-SIGNATURE` carrying `transaction` (a signed USDC `transfer`) is verified from its own bytes: the token,
recipient and amount are the signed call's arguments, the payer's signature must verify for this network's
passphrase (a testnet signature fails on mainnet and the reverse), the signed invocation must be exactly the
transfer, and the transaction hash is claimed once. Then the API sends it and waits for the ledger; the facilitator
is not consulted. A `PAYMENT-SIGNATURE` that only names `txHash` (a payment already on chain) keeps the earlier
path, but a transfer found on Horizon must move the configured USDC contract (code, issuer and network), not any
asset named USDC. x402 on mainnet refuses to start in this release.

## Background work

- **Indexer** (`ESCROW_V2_INDEXER_INTERVAL_SECONDS`, default 10): reads both contracts' events from RPC from
  `ESCROW_V2_START_LEDGER`, stores them and projects each escrow's state.
- **Keeper** (`KEEPER_SECRET_KEY`, every `ESCROW_V2_KEEPER_INTERVAL_SECONDS`): calls the permissionless
  functions when they are due (`refund_expired`, `release_after_review`, `split_after_arbitration_timeout`,
  `claim`) and extends the TTL of open escrows and registered agents every `ESCROW_V2_TTL_INTERVAL_SECONDS`. The
  keeper is a plain fee-paying account with no power in the contracts: any other account can make the same calls,
  and the e2e run does. It also refunds expired v1 escrows (`refund_to_client` is permissionless after the
  deadline). Use an address in `refused_arbiters` (the deployer) so it can never be chosen as an arbiter.

## Migration from v1

- `LEGACY_ORCHESTRATOR_SETTLEMENT` (default `false`): while `true`, the v1 hire, team and A2A routes keep settling,
  refunding and attesting with the orchestrator key. Turn it on in production only until the dashboard moves to v2
  and the open v1 escrows have closed; with it off, the orchestrator key settles nothing.
- `LEGACY_WALLET_CHALLENGES` (default `true`): the v1 sign-in challenges. Turn it off once the dashboard signs in
  with SEP-53.
- The REP asset is retired: reputation lives in tool-registry-v2. The v1 contracts stay deployed and immutable.
