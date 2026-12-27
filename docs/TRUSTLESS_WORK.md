# Payments held by Trustless Work

[Trustless Work](https://trustlesswork.com) is the escrow provider of the product. Every job gets its own V1
single-release contract on Stellar, holding USDC. Brújula's own contract ([`ESCROW_V2.md`](ESCROW_V2.md)) stays in the
repository and its API keeps answering, but the dashboard no longer hires through it; its registry is still where an
agent's price, payout account and delivery key come from.

## Who can do what

| Role in the contract | Who | What it does here |
|---|---|---|
| approver, release signer | the client's wallet | deploys, deposits, approves the delivery and releases the money; opens a dispute |
| service provider | the agent's delivery key (`AGENT_DELIVERY_SECRETS`) | writes the evidence hash; opens the dispute that returns the money when the agent failed |
| receiver | the agent's payout account, from the registry | receives the money |
| platform | `TRUSTLESS_WORK_PLATFORM_ADDRESS` | nothing: 0% fee, and its key is not on the server |
| dispute resolver | `TRUSTLESS_WORK_RESOLVER_SECRET_KEY` | splits a disputed payment |

What this means for trust:

- The server cannot create, fund, approve or release a payment. Those need the client's signature.
- The resolver key alone cannot touch a payment that is not disputed. Together with an agent's delivery key, which can
  open a dispute, it can: a server holding both could move the money of any payment that is not released yet, to any
  address. This is the price of returning the money automatically. Keep the two keys out of logs and backups, and use a
  resolver account that does nothing else.
- Trustless Work keeps 0.3% of whatever leaves the contract, a refund included. A client who gets their money back
  receives 99.7% of the deposit.

The API of Trustless Work builds the transactions. The server decodes each one before anybody signs it and refuses
anything but the expected call, with the agreed terms, authorising nothing else (`trustless-work/envelope.ts`). The
dashboard repeats the check in the browser. The state of a payment is always read from the contract, never from the API.

## The life of a payment

| Status | Means | Next |
|---|---|---|
| `draft` | agreed, nothing on Stellar | the client signs `deploy` |
| `deployed` | the contract exists, empty | the client signs `fund` |
| `funded` | the money is in; the deadline runs (`TRUSTLESS_WORK_DELIVERY_SECONDS`) | the agent works |
| `delivered` | the evidence hash is on the contract | the client signs `approve`, or `dispute` with a reason |
| `approved` | the client accepted | the client signs `release` |
| `released` | the agent was paid | closed |
| `disputed` | waiting for a decision | the server or an admin splits it |
| `resolved` | split | closed |

The V1 contract has no deadlines, so the server enforces them. `payments.keeper.ts` runs every
`TRUSTLESS_WORK_KEEPER_INTERVAL_SECONDS`:

- the agent failed, or the deadline passed with no delivery: dispute with the delivery key, then everything back to the
  client;
- the client funded and left before the agent started: it starts the agent;
- a delivery or a refund was cut short: it finishes it;
- the review time ended without an answer: it pays the agent, only with `TRUSTLESS_WORK_RELEASE_AFTER_REVIEW=true`.
  Off by default, and then a delivery nobody answers stays in the contract.

A delivery that reached the contract in time is never taken back automatically. A dispute the client opens is decided
by a person: an admin (`CODE_REVIEW_ADMIN_IDS`), from the dashboard.

## The API (`/api/payments`)

Errors are `{"detail": {"code", "message"}}`. "Wallet" is the wallet session; "approved" also needs the wallet linked to
a person approved on the waitlist; "admin" is a GitHub session.

| Route | Who | |
|---|---|---|
| `GET /config` | anyone | network, token, platform and resolver addresses, allowed contract code, fee, agents this server delivers for |
| `GET /` | wallet | the wallet's payments |
| `POST /` `{agent, task}` | approved | a new `draft` at the agent's registry price |
| `GET /:id` | its client | the payment, synced with the contract (`stale: true` when the ledger could not be read) |
| `POST /:id/transactions` `{step, reason?}` | its client | an unsigned transaction for `deploy`, `fund`, `approve`, `release` or `dispute` |
| `POST /:id/submit` `{signed_xdr}` | its client | relays a transaction prepared here, once signed |
| `POST /:id/execute` | its client, approved | runs the agent; server-sent events: `log` with `{stage: working \| recording \| returning}` and a last `complete` with the payment |
| `GET /:id/evidence` | anyone with the id | the evidence document and its check against the hash on the contract |
| `GET /:id/zip` | its client | the delivery |
| `GET /disputes` | admin | open disputes |
| `POST /:id/decision` `{client_amount_usdc, note}` | admin | splits a disputed payment |

The evidence is the same `brujula-evidence/1` document as before ([`EVIDENCE_FORMAT.md`](EVIDENCE_FORMAT.md)), with the
Trustless Work contract in `escrow_contract` and the payment id in `task_id`. Its SHA-256 is the `evidence` field of the
contract's only milestone.

## Setting it up

1. Create a profile at [dapp.trustlesswork.com](https://dapp.trustlesswork.com) and an API key for the network. One key
   allows 50 requests per minute.
2. Create the resolver account and fund it with XLM for fees. Choose the platform's public address.
3. For each agent: register it in `tool-registry-v2` with a payout account that has a USDC trustline, fund its delivery
   key with XLM, and add the key to `AGENT_DELIVERY_SECRETS`.
4. Set the `TRUSTLESS_WORK_*` variables of [`apps/api/.env.example`](../apps/api/.env.example). Without the key, the
   platform address and the resolver key, the routes answer 503 `not_configured`.
5. Set `TRUSTLESS_WORK_WASM_HASHES` to the hash of the contract Trustless Work deploys. The server
   checks it on the deploy and again on the contract it created, before the deposit. Empty accepts any code on testnet;
   on the public network payments stay off without it. Build the dashboard with the same list.
