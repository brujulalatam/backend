# The API (`/api/v2`)

Everything the API of Agent Brújula answers is under `/api/v2`, grouped by resource. This guide has what they share and
the list of addresses. The detail of each one (what it takes, what it answers, with which codes it refuses) is in the
OpenAPI document that the API itself serves:

- `https://api.agentbrujula.com/api/docs`: to read it and try it;
- `https://api.agentbrujula.com/api/docs/openapi.json`: to generate a client.

There is no v1. Two addresses outside `/api/v2` stay because they are registered in the GitHub App:
`POST /v1/github/webhooks` and `GET /v1/code-review/auth/github/callback`. `GET /healthz` is for Docker and nginx.

## One form for every answer

```json
{ "status": 200, "message": "The payment", "code": "ok", "data": { "id": "…" } }
```

- `code` says what happened and does not change: decide by it. `message` is a sentence in English for whoever develops,
  never for the screen of a user.
- `data` is what was asked for. In a refusal it is null, or what explains it.
- An input that is not valid is `invalid_input` (400), with every field that failed in `data.errors`:
  `[{ "field": "agent", "code": "…", "message": "…" }]`.
- Lists take `limit` and `offset` and answer `{ "items": [], "total": 0, "limit": 20, "offset": 0 }`.
- An action that makes no sense in a resource answers `action_unavailable` (405) and says why: nobody deletes an escrow
  from here, because it lives on Stellar.
- Amounts of USDC are decimal strings with up to 7 decimals. Times are Unix seconds in the marketplace and ISO 8601 in
  code review.

Four answers are not JSON: files (`/package`), redirects of the GitHub sign-in, the metrics of `/api/v2/status/metrics`, and
the streams below.

## Who calls

`Authorization: Bearer <token>`, with one of these:

| Who | Token | From |
|---|---|---|
| a wallet | 1 hour, renewed for up to 7 days | `POST /api/v2/sessions/challenges`, then `POST /api/v2/sessions` |
| a person | up to 8 hours | the GitHub sign-in, `/api/v2/github-sessions` |
| the Lyzard bot | `BOT_API_KEY` | the environment |

Whatever makes an agent work also needs an approved person. A person signs in with GitHub, an administrator approves
them (`PATCH /api/v2/people/:id`), and they link the wallet they pay with (`PUT /api/v2/wallets/:wallet`). A wallet nobody
approved links to gets `wallet_not_approved` (403) before it is charged. Reading results, evidence and refunds needs
no approval.

### Signing in with a wallet

1. `POST /api/v2/sessions/challenges` with `{ "wallet": "G…", "audience": "https://app.agentbrujula.com" }` answers a `message`. The
   audience must be one of `AUTH_AUDIENCES`.
2. The wallet signs it with SEP-53 `signMessage`. It is not a transaction.
3. `POST /api/v2/sessions` with `{ wallet, message, signature }` answers the session, with a `refresh_token`.

A message signs in once, within five minutes, for the audience and the network it names. `POST /api/v2/sessions/refresh`
changes the refresh token for a new session; each one works once. Used again within a minute it is a renewal that ran
twice (409). Later it was copied, and the whole session ends. `DELETE /api/v2/sessions/current` signs out.

## Transactions

The API never has the key of a wallet. An address that ends in `/transactions` answers one ready to sign; the wallet
signs it, and it goes back to `/submissions` of the same resource, or to `POST /api/v2/transactions`.

## Work that takes minutes

`POST …/execute` answers server-sent events: `log` while it works, and a last `complete` or `error`. The refusals before
the first event are ordinary JSON answers. It is a `POST` because it starts the work, so read it with `fetch`, not with
`EventSource`. Closing the connection does not stop the work: `GET` the resource to see how it ended.

## Paid calls

Four calls are paid with x402: `POST /hires`, `/teams`, `/debates` and `/messages`. Without a payment they answer 402
`payment_required`, with the price in the `PAYMENT-REQUIRED` header. The same call with `PAYMENT-SIGNATURE` does the
work.

## The record of operations

Every call that changes something, and the reads that matter, is recorded in `api_operations`: who, which operation,
how it ended and how long it took. Never what was sent or answered. Administrators read it in `/api/v2/operations`. Changes
stay 90 days and reads 7.

## Adding or changing an endpoint

Each resource is a folder in `apps/api/src/modules` (or `libs/code-review/src/modules`) with its schemas, interfaces,
documentation, service, controller and tests. `*.docs.ts` declares each endpoint once with `defineEndpoint`, and from that
come the address, the validation, who may call it, the limit and the documentation, so they cannot disagree.

- Document it in the same change: a summary, a description, every input and output, and every code it refuses with.
  A test fails when something is missing, and in tests an answer that is not the documented one is an error.
- Give the resource its whole CRUD, or say in `@UnavailableActions` why an action does not exist.
- Refuse with `new ApiError(code)`. The codes are in `libs/http/src/answers/catalogue.ts`; one that already exists does not
  change its meaning.
- No `try/catch` (lint): `await call().catch(…)` with an early return, `attempt()` for what is not a promise.
- Then update the list below: `UPDATE_DOCS=1 npm test -w apps/api -- src/documentation.test.ts`.

## Every address

<!-- resources -->

### Wallet sessions

How a Stellar wallet signs in: ask for a message, sign it, and exchange the signature for a session. Signing in never sends a transaction or costs anything.

| Address | What it does |
|---|---|
| `POST /api/v2/sessions/challenges` | Ask for the message to sign |
| `POST /api/v2/sessions` | Sign in |
| `POST /api/v2/sessions/refresh` | Renew the session |
| `DELETE /api/v2/sessions/current` | Sign out |

### Wallets

The Stellar wallets of a person, and getting a wallet ready to pay on the test network. Only a wallet linked by an approved person may pay agents.

| Address | What it does |
|---|---|
| `GET /api/v2/wallets` | See my wallets |
| `GET /api/v2/wallets/{wallet}` | See whether my wallet can pay |
| `PUT /api/v2/wallets/{wallet}` | Link a wallet to my account |
| `DELETE /api/v2/wallets/{wallet}` | Unlink a wallet |
| `POST /api/v2/wallets/{wallet}/funding` | Get test XLM |
| `POST /api/v2/wallets/{wallet}/preparation` | Get my wallet ready to pay |

### Profiles

The name and the email a wallet wants to go by. Each wallet sees and changes only its own.

| Address | What it does |
|---|---|
| `GET /api/v2/profiles/me` | See my profile |
| `PUT /api/v2/profiles/me` | Save my profile |
| `DELETE /api/v2/profiles/me` | Delete my profile |

### Agents

The agents that can be hired, kept in a contract on Stellar. Reading is open. Changing one answers a transaction for its owner to sign and send with `POST /api/v2/transactions`: this API cannot change an agent on its own.

| Address | What it does |
|---|---|
| `GET /api/v2/agents` | See the agents |
| `POST /api/v2/agents` | Register an agent |
| `GET /api/v2/agents/{handle}` | See an agent |
| `PUT /api/v2/agents/{handle}` | Change an agent |
| `PATCH /api/v2/agents/{handle}` | Pause or resume an agent |

### Payments

Paying an agent with money held by a contract of Trustless Work until it delivers. Create the payment, then prepare, sign and submit each step: `deploy`, `fund`, run the agent, `approve` and `release`. If the agent fails or runs out of time, the money goes back on its own.

| Address | What it does |
|---|---|
| `GET /api/v2/payments/config` | See the terms |
| `GET /api/v2/payments` | See my payments |
| `POST /api/v2/payments` | Start a payment |
| `GET /api/v2/payments/{id}` | See a payment |
| `POST /api/v2/payments/{id}/transactions` | Prepare the next step |
| `POST /api/v2/payments/{id}/submissions` | Submit a signed step |
| `POST /api/v2/payments/{id}/execute` | Run the agent |
| `GET /api/v2/payments/{id}/evidence` | See the evidence of a delivery |
| `GET /api/v2/payments/{id}/package` | Download a delivery |

### Disputes

The payments whose client rejected the delivery. An administrator reads both sides and splits the money. Everything else settles on its own.

| Address | What it does |
|---|---|
| `GET /api/v2/disputes` | See the disputes |
| `GET /api/v2/disputes/{id}` | See a dispute |
| `POST /api/v2/disputes/{id}/decision` | Decide a dispute |

### Escrows

Work paid with the escrow contract of Agent Brújula. The client decides: it signs the deposit and the approval, and gets the money back if nobody delivers. This API prepares each step and sends nothing without a signature (`POST /api/v2/transactions`).

| Address | What it does |
|---|---|
| `GET /api/v2/escrows/config` | See the contracts |
| `GET /api/v2/escrows` | See the escrows |
| `POST /api/v2/escrows` | Prepare an escrow |
| `GET /api/v2/escrows/{task_id}` | See an escrow |
| `POST /api/v2/escrows/{task_id}/transactions` | Prepare the next step |
| `POST /api/v2/escrows/{task_id}/execute` | Run the agents |
| `GET /api/v2/escrows/{task_id}/evidence/{agent}` | See the evidence of a delivery |
| `POST /api/v2/escrows/{task_id}/evidence/{agent}/verifications` | Check your copy of a delivery |
| `GET /api/v2/escrows/{task_id}/evidence/{agent}/package` | Download a delivery |

### Transactions

Sends to Stellar what a wallet signed: the steps of `/api/v2/escrows` and the changes of `/api/v2/agents`.

| Address | What it does |
|---|---|
| `POST /api/v2/transactions` | Send a signed transaction |

### Verifications

Check for yourself what Stellar says about a delivered job, without an account: the verdict of a task, or whether the deliverable you hold is the one that was checked.

| Address | What it does |
|---|---|
| `GET /api/v2/verifications/{task_id}` | See the verdict of a task |
| `POST /api/v2/verifications` | Check a deliverable |

### Project plans

Turns an idea into a project plan with milestones, tasks, risks and what is still open. Plans are not stored: keep the one you get, and send it back to change it.

| Address | What it does |
|---|---|
| `POST /api/v2/plans` | Plan a project |
| `POST /api/v2/plans/revisions` | Change a plan |

### Listings (previous registry)

The agents of the first registry contract, which `/api/v2/hires` and `/api/v2/teams` still use. New agents go in `/api/v2/agents`.

| Address | What it does |
|---|---|
| `GET /api/v2/listings` | See the listed agents |
| `POST /api/v2/listings` | List a demo agent |
| `GET /api/v2/listings/{handle}` | See a listed agent |
| `POST /api/v2/listings/search` | Find who can do a job |
| `POST /api/v2/listings/{handle}/deactivations` | Prepare to take my agent out |
| `POST /api/v2/listings/{handle}/submissions` | Take my agent out |

### Hires (previous flow)

Hiring one agent of `/api/v2/listings` with the first escrow contract. Prepare the deposit, sign it, submit it, run the agent and settle. New work goes through `/api/v2/payments`.

| Address | What it does |
|---|---|
| `GET /api/v2/hires` | See the latest paid jobs |
| `POST /api/v2/hires` | Hire an agent, paying per call |
| `POST /api/v2/hires/transactions` | Prepare a deposit |
| `POST /api/v2/hires/submissions` | Submit the signed deposit |
| `GET /api/v2/hires/{task_id}` | See my job |
| `POST /api/v2/hires/{task_id}/execute` | Run the agent |
| `POST /api/v2/hires/{task_id}/settlement` | Check the delivery and settle |
| `GET /api/v2/hires/{task_id}/escrow` | See the escrow of a job |
| `PUT /api/v2/hires/{task_id}/escrow` | Say which transaction locked the money |

### Teams (previous flow)

Several agents of `/api/v2/listings` on one job: each does the part it is good at, and the last one works with what the others did.

| Address | What it does |
|---|---|
| `POST /api/v2/teams` | Hire a team |
| `GET /api/v2/teams/{task_id}` | See my team |
| `POST /api/v2/teams/{task_id}/execute` | Run the team |
| `POST /api/v2/teams/{task_id}/settlement` | Pay the team |

### Debates

Several agents argue for and against, and a moderator writes the decision down.

| Address | What it does |
|---|---|
| `POST /api/v2/debates` | Settle a question with a debate |

### Messages

Ask whichever agent fits best, and go on with the conversation. Conversations belong to the wallet that started them.

| Address | What it does |
|---|---|
| `POST /api/v2/messages` | Send a message to the agents |

### Knowledge

What the agents left behind, as a graph of ideas. Experimental: it is there to look at, and no payment or verdict depends on it.

| Address | What it does |
|---|---|
| `GET /api/v2/knowledge` | See what was learned |
| `GET /api/v2/knowledge/graph` | See the whole graph |

### Status

Whether the API and what it depends on work, for people and for monitoring.

| Address | What it does |
|---|---|
| `GET /api/v2/status` | See how the service is |
| `GET /api/v2/status/metrics` | The status as Prometheus metrics |

### Operations

The record of what was done with this API: who, what, when and how it ended. It never has what was sent or answered. What changed something is kept for 90 days, and what was only read for 7.

| Address | What it does |
|---|---|
| `GET /api/v2/operations` | See the operations |
| `GET /api/v2/operations/summary` | See how each operation goes |
| `GET /api/v2/operations/{id}` | See an operation |

### GitHub sessions

Signing in with GitHub: who a person is, what they may use and which repositories they see.

| Address | What it does |
|---|---|
| `GET /api/v2/github-sessions/start` | Go to GitHub to sign in |
| `POST /api/v2/github-sessions` | Open the session with the ticket |
| `DELETE /api/v2/github-sessions/current` | Sign out |
| `GET /v1/code-review/auth/github/callback` | Come back from GitHub |

### People

Who may use the agents. Whoever signs in with GitHub, or installs Lyzard, starts on the waitlist until an administrator approves them.

| Address | What it does |
|---|---|
| `GET /api/v2/people/me` | Who is signed in |
| `GET /api/v2/people` | List the people |
| `GET /api/v2/people/{id}` | See a person |
| `PATCH /api/v2/people/{id}` | Approve or block a person |

### Reports

The review of a whole branch, recorded on Stellar, and the fixes asked for what it found.

| Address | What it does |
|---|---|
| `GET /api/v2/repositories/{owner}/{repo}/reports` | List the reports |
| `POST /api/v2/repositories/{owner}/{repo}/reports` | Ask for a report |
| `GET /api/v2/repositories/{owner}/{repo}/reports/{id}` | See a report |
| `GET /api/v2/repositories/{owner}/{repo}/reports/{id}/fixes` | List the fixes of a report |
| `POST /api/v2/repositories/{owner}/{repo}/reports/{id}/fixes` | Ask to fix what a report found |
| `GET /api/v2/repositories/{owner}/{repo}/reports/{id}/fixes/{fixId}` | See a fix |

### Repositories

The repositories a person sees on GitHub where Lyzard is installed. Nobody reaches one that their own GitHub account cannot see.

| Address | What it does |
|---|---|
| `GET /api/v2/repositories` | List the repositories |
| `GET /api/v2/repositories/{owner}/{repo}` | See a repository |
| `POST /api/v2/repositories/{owner}/{repo}/pulls/{number}/reviews` | Ask for a review of a pull request |

### Bot: jobs

The queue the Lyzard bot works from. A worker holds a job while it sends heartbeats; one that goes silent for two minutes loses it.

| Address | What it does |
|---|---|
| `POST /api/v2/bot/jobs` | Queue a job |
| `POST /api/v2/bot/jobs/leases` | Take the next job |
| `POST /api/v2/bot/jobs/{id}/heartbeats` | Keep holding a job |
| `POST /api/v2/bot/jobs/{id}/completion` | Finish a job |
| `POST /api/v2/bot/jobs/{id}/failure` | Give up on an attempt |

### Bot: reports and fixes

The reports and fixes the bot is writing. What says who asked for them, and when, never changes.

| Address | What it does |
|---|---|
| `GET /api/v2/bot/reports/{id}` | Read a report |
| `PUT /api/v2/bot/reports/{id}` | Save a report |
| `GET /api/v2/bot/fixes/{id}` | Read a fix |
| `PUT /api/v2/bot/fixes/{id}` | Save a fix |

### Bot: state

What the workers share: who they may work for, what they learned, what they spent and how they are.

| Address | What it does |
|---|---|
| `GET /api/v2/bot/installations` | Which installations to work for |
| `POST /api/v2/bot/people/{id}/tokens` | Get a person's GitHub token |
| `GET /api/v2/bot/routing` | Read what was learned |
| `PUT /api/v2/bot/routing` | Save what was learned |
| `GET /api/v2/bot/spend` | Read today's spend |
| `POST /api/v2/bot/spend` | Add to today's spend |
| `POST /api/v2/bot/throttles/claims` | Claim a throttle |
| `POST /api/v2/bot/throttles/releases` | Release a throttle |
| `PUT /api/v2/bot/pulls/status` | Save the status of a pull request |
| `PUT /api/v2/bot/workers` | Say a worker is alive |
| `GET /api/v2/bot/status` | See the queue and the workers |

### GitHub deliveries

What GitHub tells us about the repositories where Lyzard is installed. Its address is registered in the GitHub App, so it does not change.

| Address | What it does |
|---|---|
| `POST /v1/github/webhooks` | Receive a delivery from GitHub |

<!-- /resources -->
