# The bot's side of the API

How the Lyzard bot (`brujulalatam/bot`) and the backend (`@brujula/code-review` in `apps/api`) talk. The bot has
no HTTP server and no database: GitHub sends webhooks to the backend, the backend turns them into jobs in Postgres,
and the bot leases those jobs over this API, does the work with GitHub, Claude and Stellar, and writes every
result back here.

```
GitHub ──webhook──▶ POST /v1/github/webhooks ──▶ code_review_deliveries + code_review_jobs (github.event)
                                                          │
bot ◀──── POST /api/v2/bot/jobs/leases (waits) ──────────┘
bot ──── replays the delivery through Lyzard's handlers ──▶ POST /api/v2/bot/jobs (pr.review, pr.merge, ...)
bot ──── reports, routing memory, spend, statuses ───────▶ /api/v2/bot/*
dashboard ──▶ /api/v2/repositories/* ──▶ jobs (pr.review-request, repo.project, repo.fix) + reports from Postgres
```

Secrets stay where they are used. The backend has `GITHUB_WEBHOOK_SECRET`, the App's OAuth client, `BOT_API_KEY`
and `CODE_REVIEW_SESSION_SECRET`. It never gets the App's private key, the Anthropic key or the Stellar writer
secret, which only the bot has.

What each address takes and answers is in the documentation of the API (`/api/docs`), and the list in
[`API_V2.md`](API_V2.md). This guide has what an address alone does not say: how the queue behaves and who owns what.

## Authentication

Every `/api/v2/bot/*` address needs `Authorization: Bearer ${BOT_API_KEY}`, compared in constant time. A missing or wrong
key gets 401 `bot_key_invalid`; without `BOT_API_KEY` on the backend, 503 `not_configured`.

The bot decides by `code`. It retries network errors, 5xx and 429 with exponential backoff, and never retries other
4xx.

## Webhooks: `POST /v1/github/webhooks`

This route is called by GitHub, not by the bot. Set it as the GitHub App's webhook URL:
`https://api.agentbrujula.com/v1/github/webhooks`.

1. `X-Hub-Signature-256` is checked over the raw body with `GITHUB_WEBHOOK_SECRET`, in constant time. A bad
   signature gets 401 `webhook_signature_invalid`.
2. `ping` gets 202, `{ "status": "pong" }` in `data`.
3. The delivery is stored once per `X-GitHub-Delivery`. A redelivery gets 202 `{ "status": "duplicate" }`.
4. If the event and action are ones Lyzard handles, a `github.event` job is queued in the same transaction and the
   route answers 202 `{ "status": "queued", "jobId": "..." }`. These are the handled events:
   - `pull_request` (opened, reopened, synchronize, ready_for_review, labeled, unlabeled, closed)
   - `check_run` (requested_action, rerequested, completed)
   - `installation.created` and `installation_repositories.added`
   - `issue_comment` (created, edited) and `pull_request_review_comment.created`
   - `workflow_run.completed`
5. Any other delivery is recorded and gets 202 `{ "status": "ignored" }`.

The route answers right away. All the work happens in the bot.

## Jobs

A job has this shape:

```jsonc
{
  "id": "123",                       // string (bigint)
  "type": "pr.review",
  "payload": { },                    // per type, see the table below
  "attempts": 1,                     // including this one
  "maxAttempts": 3,
  "leaseToken": "uuid",              // proves the lease; send it back on every call about this job
  "leaseExpiresAt": "2026-12-17T12:00:00.000Z",
  "serialKey": "acme/app#7",         // or null
  "createdAt": "2026-12-17T11:59:00.000Z"
}
```

### Ordering, coalescing and deduplication

- **Serial key.** Jobs with the same `serialKey` run one at a time, in the order they became due: a job is not
  leased while another job with its key is running, or while an older due job with its key is waiting. Lyzard's
  in-process queue worked per pull request; this is the same rule in Postgres, leased with
  `FOR UPDATE SKIP LOCKED`. These are the keys in use:
  - `owner/repo#number` (lowercase) for every pull request job;
  - `event:owner/repo` for deliveries, so the deliveries of one repository are routed in order;
  - `owner/repo#branches` for branch cleanup;
  - `project:owner/repo` for project reviews;
  - `sweep:branches` and `sweep:labels` for the sweeps.
- **Coalescing.** A job with `coalesce: "<tag>"` replaces the queued, not yet running, job with the same serial key
  and tag (unique index on `serialKey|tag` over queued jobs). With `debounce: true` the replaced job's start also
  moves to `delayMs` from now. If a job with the same key and tag is already running, a new job is queued after
  it. If the running one then fails and asks for a retry, it is marked `superseded`, because the newer job
  replaces it.
- **Deduplication.** `dedupeKey` makes enqueueing idempotent: a second job with a key already seen is not queued,
  and the answer is the first job's id with `duplicate: true`. The bot derives these keys from the delivery that
  caused the job (`<deliveryId>|<type>|<serialKey>|<coalesce>|<n>`), so a `github.event` job that is retried
  after it enqueued half of its follow-ups does not queue them twice. Keys are kept 7 days.

### Leases, retries and dead letters

- A lease lasts 120 s. The bot sends a heartbeat every 30 s.
- If a lease expires because the worker died or lost the backend, the backend puts the job back in the queue
  (checked every 15 s). If that was the job's last attempt, the job is dead-lettered instead.
- A failed attempt with `retry: true` is queued again after a backoff of 30 s × 2^(attempts − 1), capped at
  15 min. After `maxAttempts`, or with `retry: false`, the job is `dead`.
- The bot sends `retry: true` only when the error is transient (network, 5xx, 429, rate limits) and the attempt
  spent nothing on Claude. A review that already paid for a model call is not run again on its own.
- A dead `repo.project` job marks its report `failed`. After a lost worker the error reads "Lyzard restarted while
  this review was running. Start it again." A dead `repo.fix` job fails its fix the same way: "Lyzard restarted
  while this fix was running. Ask for it again.", or "The fix could not run. Ask for it again."
- `queued` → `running` → `done` | `queued` (retry) | `dead` | `superseded`. Finished jobs are deleted after
  7 days and dead ones after 30.

### Job types

| Type | Queued by | Serial key / coalesce | Payload |
| --- | --- | --- | --- |
| `github.event` | backend (webhook) | `event:owner/repo` | `{ event, action, deliveryId, installationId, payload }` |
| `pr.review` | bot | PR / `review` | `{ installationId, pr: { owner, repo, number } }` |
| `pr.review-request` | bot (label, check run, checkbox) and backend (dashboard) | PR / `manual-review` | `{ installationId, pr, request: { requestedBy, source: "label" \| "check-run" \| "checkbox" \| "web" } }` |
| `pr.merge` | bot | PR / `merge`, debounced 20 s | `{ installationId, pr }` |
| `pr.mention` | bot | PR | `{ installationId, pr, mention: { kind, commentId, author, request, path?, line?, diffHunk?, inReplyTo? } }` |
| `pr.actions` | bot | PR | `{ installationId, pr, actionIds, requestedBy }` |
| `pr.ci` | bot | PR / `ci`, debounced 30 s | `{ installationId, pr }` |
| `pr.release` | bot | PR / `release:<owner/repo>@<tag>`, delayed 1 to 5 min between looks | `{ installationId, pr, watch: { groupId, release: { name, url, owner, repo, tag, from }, pull: { number, headSha } \| null, author, polls, deadline, handedOff } }` |
| `repo.branch-cleanup` | bot | `owner/repo#branches` / `delete:<branch>` | `{ installationId, repo: { owner, repo }, defaultBranch, branch: { headRef, headSha, baseRef } }` |
| `repo.project` | backend (dashboard) | `project:owner/repo`, `maxAttempts: 1` | `{ installationId, reportId }` |
| `repo.fix` | backend (dashboard) | `fix:owner/repo`, `maxAttempts: 1` | `{ installationId, fixId }` |
| `sweep.branches` | backend scheduler, every 6 h | `sweep:branches` / `sweep` | `{}` (each repository is still swept at most once a day, see throttles) |
| `sweep.labels` | bot, at startup | `sweep:labels` / `sweep` | `{}` |

### The life of a lease

- `POST /api/v2/bot/jobs/leases` with `{ worker, waitMs }` (25 000 at most) is held open while there is no work. It wakes up
  at once when a job is queued in the same API process, and looks again every second otherwise. With nothing due it
  answers `{ "job": null }`. If the bot hangs up after a job was leased for it but before the answer went out, the job is
  given back without counting the attempt.
- `POST …/:id/heartbeats` keeps it. 409 `lease_lost` means the lease expired and the job went back to the queue: the bot
  stops sending heartbeats and lets the attempt finish, and its later `completion` or `failure` is refused.
- `POST …/:id/completion` closes it. Sending it again with the same token is harmless.
- `POST …/:id/failure` with `{ leaseToken, error, retry }` closes the attempt. `error` holds no secrets, 2000 characters at
  most. It answers where the job went: `queued`, `dead` or `superseded`.
- `POST /api/v2/bot/jobs` queues one. Besides `type` and `payload` it takes `serialKey`, `coalesce`, `delayMs` (24 h at most),
  `debounce` (with `coalesce`), `maxAttempts` (1 to 10, 5 by default) and `dedupeKey`.

`GET /api/v2/bot/status` counts the queued, running and dead jobs and lists the workers of the last 5 minutes.

## Project reports

These replace Lyzard's `data/projects/<owner>/<repo>/<id>.json`. Reports are created by the backend when the
dashboard asks for a project review (`status: "queued"`). The bot only reads and updates them. A `ProjectReport`
has the same shape as in Lyzard's `src/project/store.ts`.

- The bot reads one with `GET /api/v2/bot/reports/:id` and sends the whole report, in order, on every step with
  `PUT /api/v2/bot/reports/:id` `{ report, ledgerKey? }`.
- `id`, `owner`, `repo`, `branch`, `requestedBy`, `language` and `createdAt` keep their stored values.
- Once the report is recorded on Stellar, the bot sends `ledgerKey`, the hex of
  `HMAC-SHA256(stateSecret, "lyzard:project:<owner>/<repo>@<id>")`. The backend then checks the record without knowing
  the state secret: it reads `Record(ledgerKey)` from the PR-state contract and compares the digest with
  `reportDigest(report)` (canonical JSON SHA-256, identical in both repositories).
- 409 `report_finished`: the stored report is already `done` or `failed`, for example because it was failed after its
  worker vanished. Finished reports never change. 409 `repository_mismatch` and 400 `id_mismatch` are mistakes of the bot.

The backend keeps the newest 30 reports per repository. One project review runs per repository at a time.

## Report fixes

From a finished report the dashboard asks Lyzard to fix one finding, or every finding no fix covers yet. Each
request is a `ReportFix` (table `code_review_fixes`, deleted with its report). Reports never change once finished,
because their digest is on Stellar, so what happened to each finding is kept on the fix.

- The bot runs `repo.fix`. It changes the code on a new branch, opens one pull request against the report's branch
  with the `merge.hold_label` label (a person merges fixes), and Lyzard reviews that pull request like any other.
  Fixes of one repository run one at a time.
- The bot reads one with its report in `GET /api/v2/bot/fixes/:id` and saves it with `PUT /api/v2/bot/fixes/:id` `{ fix }`.
  `id`, `reportId`, `owner`, `repo`, `scope`, `findingIds`, `requestedBy`, `language` and `createdAt` keep their stored values, and
  a finished fix never changes (409 `fix_finished`).
- `ReportFix`: `{ id, reportId, owner, repo, scope: "finding" | "all", findingIds, status: "queued" | "running" |
  "done" | "failed", requestedBy, language, createdAt, finishedAt, error, progress: { part, parts } | null,
  pull: { number, url, branch } | null, outcomes: [{ findingId, status: "fixed" | "human" | "not-a-problem" |
  "failed", note }], usage }`. A `done` fix with `pull: null` changed nothing: every outcome says why.
- A finding counts as covered while a queued or running fix includes it, and once a done fix opened a pull request
  with that finding `fixed`. "Fix all" takes only uncovered findings; asking again for one finding a running fix
  covers returns that fix.

## Routing memory

This replaces Lyzard's `data/routing.json`. Each scope is `owner/repo|task` (lowercase repository) and holds the
`ScopeStats` the bot's `RoutingMemory` uses.

- `GET /api/v2/bot/routing?scope=<scope>` answers `{ stats, revision }`. Revision 0 means the scope was never saved.
- `PUT /api/v2/bot/routing` with `{ scope, stats, revision }` saves only over the revision it was read from. Otherwise 409
  `revision_mismatch`, and the bot reads again and retries, up to 3 times. The backend keeps the 1000 most recently
  updated scopes.

## Daily spend

This replaces Lyzard's in-memory budget, so every worker shares one `LYZARD_DAILY_BUDGET_USD`.

- `GET /api/v2/bot/spend` answers `{ day, spentUsd }` of the current UTC day.
- `POST /api/v2/bot/spend` with `{ usd }` adds to it, atomically, and answers the new total. It counts each time it is sent.

## Throttles

These are claims for periodic work, for example the daily branch sweep of each repository
(`branch-sweep:<owner/repo>`).

- `POST /api/v2/bot/throttles/claims` with `{ key, intervalMs }` answers `{ claimed: true }` when the key was never claimed or
  was last claimed more than `intervalMs` ago. Exactly one caller wins.
- `POST /api/v2/bot/throttles/releases` with `{ key }` forgets the claim, for example when the sweep failed or the
  repository turned it off.

## Installations and the waitlist

The GitHub App is public, so anyone can install it, but Lyzard only works for people an admin approved.

- An installation is enabled when the account it is on, or the person who installed it, is approved or an admin.
  Installations from before the waitlist stay enabled (`trusted`).
- Deliveries of any other installation answer 202 `{ "status": "not-approved" }` and queue no job, so they cost
  nothing. They are not replayed after an approval: the next event on the pull request is the first one reviewed.
- Reviews, project reports and fixes asked for from the dashboard need an enabled installation too: 403
  `installation_not_approved` otherwise, even for an approved person.
- Whoever installs the App joins the waitlist, even without signing in to the dashboard.
- `GET /api/v2/bot/installations` answers the enabled ones. The bot's sweeps skip every other installation.
- Approving someone queues `sweep.labels`, which gives their repositories the review label.

## Acting as a person: `POST /api/v2/bot/people/:id/tokens`

Lyzard opens the pull request a person asked for (an option they ticked) as that person. `:id` is their numeric
GitHub id. Answers 201 with `{ token, login }`, or 404 `user_token_not_found` when they never signed in to the dashboard,
are blocked, or GitHub refused to renew their grant (for example because they revoked the App): the bot then opens
the pull request as itself. A token that has not expired yet is returned without asking GitHub, so it may already be
revoked: when GitHub answers 401 with it, the bot opens the pull request as itself too.

- Signing in to the dashboard stores the grant (`code_review_grants`), encrypted like the session's token and kept
  after the session ends. GitHub limits it to what both the person and the App may do.
- Tokens expire after 8 h. One with less than 10 minutes left is renewed with its refresh token (6 months, good
  once), with the row locked. Only GitHub's refusal deletes the grant; an outage answers 5xx.
- The bot must only use it for a request that person just made, and never write it to a log.

## Pull request statuses

After every dashboard comment save, the bot sends a summary of Lyzard's state on that pull request. The dashboard
shows it next to open pull requests.

- `PUT /api/v2/bot/pulls/status` with a `PullStatus`. The latest summary per pull request is kept, with these
  fields:

```jsonc
{
  "owner": "acme", "repo": "app", "number": 7, "headSha": "…",
  "review": { "sha": "…", "at": "<ISO>", "verdict": "approve" | "comment" | "request_changes", "error": null } | null,
  "openFindings": { "critical": 0, "major": 1, "minor": 2, "nit": 0 },
  "reviewingSha": null, "paused": false, "ciFailures": 0,
  "commentId": 123, "commentUrl": "https://github.com/…", "anchor": AnchorInfo | null,
  "updatedAt": "<ISO>"
}
```

The summary holds no code, no review text and no finding bodies, only counts and links. The incremental review
state stays in the signed dashboard comment, which is anchored on Stellar as before.

## Worker registry

- `PUT /api/v2/bot/workers`. Each worker sends it every 60 s with these fields:

```jsonc
{ "worker": "host-1234", "appSlug": "lyzard", "model": "…", "ledger": "testnet" | "off",
  "concurrency": 2, "running": 1, "startedAt": "<ISO>", "version": "0.1.0" }
```

When `GITHUB_APP_SLUG` is not set, the slug the newest worker reported is used for the dashboard's install link.

## Scheduler and housekeeping (backend)

Each schedule is claimed in `code_review_schedule`, so only one API process acts on it per interval:

- every 15 s: re-queue or dead-letter expired leases;
- every 6 h: queue `sweep.branches`;
- every hour, delete:
  - done and superseded jobs older than 7 days, and dead jobs older than 30 days;
  - deliveries older than 30 days and dedupe keys older than 7 days;
  - expired sessions, tickets and grants;
  - workers not seen in 7 days, spend older than 90 days, and pull statuses older than 180 days.

Set `CODE_REVIEW_SCHEDULER=off` to disable the timers, for example in tests.

## Environment

**Backend** (`apps/api`):

| Variable | Purpose |
| --- | --- |
| `GITHUB_WEBHOOK_SECRET` | verifies webhook signatures |
| `BOT_API_KEY` | the bot's bearer token, a long random string |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | the GitHub App's OAuth client, for dashboard sign-in |
| `GITHUB_APP_SLUG` | the install link (optional) |
| `CODE_REVIEW_SESSION_SECRET` | encrypts GitHub tokens at rest and seals the OAuth state cookie |
| `CODE_REVIEW_ADMIN_IDS` | numeric GitHub user ids, comma separated, of the admins who approve the waitlist |
| `DASHBOARD_URL` | where sign-in redirects to, e.g. `https://app.agentbrujula.com` |
| `API_PUBLIC_URL` | the OAuth callback base, e.g. `https://api.agentbrujula.com` |
| `CODE_REVIEW_STELLAR_NETWORK`, `CODE_REVIEW_STELLAR_RPC_URL`, `CODE_REVIEW_STELLAR_CONTRACT_ID` | read-only report record checks, no secret (prefixed so they never clash with the marketplace's `STELLAR_*`) |

A missing variable turns off only its routes, which answer 503 `not_configured`, and a warning is logged at
startup. Without `CODE_REVIEW_ADMIN_IDS` sign-in works but nobody can approve the waitlist.

**Bot:** `BACKEND_URL` and `BOT_API_KEY`, plus the GitHub App id and key, `ANTHROPIC_API_KEY`, the Stellar writer
secret and `LYZARD_STATE_SECRET`. See the bot's `.env.example`.
