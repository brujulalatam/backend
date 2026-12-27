# Agent Brújula: architecture

Four public repositories in the `brujulalatam` organization replace the two monorepos
`brujulalatam/agentbrujula` (marketplace) and `brujulalatam/lyzard` (code review bot).

| Repository | Stack | Responsibility | Public URL | VPS port |
|---|---|---|---|---|
| `landing` | Astro, static | Marketing site: Agent Brújula landing, FAQ, guides, the Lyzard product page | `https://agentbrujula.com` (`www` redirects) | static files served by nginx |
| `dashboard` | Astro SSR (`@astrojs/node`) | Every signed-in screen: marketplace app, agent catalogue, Lyzard code review screens | `https://app.agentbrujula.com` | 3002 |
| `backend` | NestJS (npm workspaces) | All data and every API: marketplace API, mcp-meta, agent pods, drun, GitHub webhooks, the Lyzard data API | `https://api.agentbrujula.com` (api), `https://mcp.agentbrujula.com` (mcp-meta) | 5050 (api), 9876 (mcp-meta) |
| `bot` | NestJS application context (no HTTP server) | Lyzard: the GitHub App's work (reviews, CI analysis, chat, fixes, merges, project reviews) | none | none |

Everything runs on the VPS behind Cloudflare. Nothing is hosted on Vercel any more.

## Rules that apply to every repository

- Imports use the `@/` alias of the package that owns the file (→ `<package>/src`); relative imports fail lint.
  Across backend workspaces, import by package name (`@brujula/database`).
- Everything technical (code, comments, logs, errors, commits, READMEs) is in English. Spanish appears only as
  end-user content (UI copy, i18n dictionaries, marketing copy). The products' UI keeps both Spanish and English.
- Each repository has `npm run check` (typecheck, lint, test, build) and it must be green.
- Secrets live only in `.env` files that are never committed (`.env.example` documents them).

## Data ownership

The backend owns all persistent data in one Postgres database (`DATABASE_URL`), one migration set per module
(`@brujula/database` `runMigrations`, table `schema_migrations(module, name)`). The bot and the dashboard hold no
database and no files of record: they read and write through the backend API. The bot may keep pure caches on
local disk (for example the code graph symbol cache), never data that would be lost if the disk were wiped.

The marketplace tables must stay compatible with the database the FastAPI service created in production
(`agentbrujula-postgres`), so the new API can start on the existing volume: create with `IF NOT EXISTS` and the
same table and column names and types.

## Backend layout

```
backend/
  libs/database       @brujula/database   pg pool + Drizzle + migration runner (shared)
  libs/code-review    @brujula/code-review  Lyzard's side of the backend (webhooks, job queue, bot API, dashboard API)
  apps/api            @brujula/api        HTTP API on :5050: MarketplaceModule + CodeReviewModule + /healthz
  apps/mcp-meta       @brujula/mcp-meta   tool registry, A2A + MCP endpoints, pod supervisor on :9876
  apps/drun           @brujula/drun       container runner CLI (nest-commander)
  pods/<name>         @brujula/pod-<name> agent pods spawned by mcp-meta as Node subprocesses
  contracts/          Soroban contracts (Rust; they compile to WASM and stay in Rust)
```

Build: `tsc` + `tsc-alias` per workspace (ESM output, `moduleResolution: Bundler`). Tests: Vitest with
`unplugin-swc` (decorator metadata). Libraries must be built before the apps typecheck (`npm run build:libs`).

## Contract A: dashboard ↔ marketplace API (unchanged)

The NestJS API keeps the FastAPI service's HTTP surface exactly: same paths, methods, request and response
bodies, status codes, headers (`PAYMENT-REQUIRED`, `PAYMENT-SIGNATURE`, `Authorization: Bearer <session JWT>`)
and SSE event formats. mcp-meta keeps the Go service's surface exactly (`/a2a`, `/a2a/stream`,
`/.well-known/agent-card.json`, `/v1/*`, `/health`, `/ready`, `/metrics`). The dashboard is ported against those
contracts as they are today.

One change: the Next.js route `POST /api/pm` (the PM's proxy into mcp-meta, which held the paid mcp-meta key and
rate-limited per wallet) moves into the API as `POST /api/pm` with the same request and response bodies. It
requires `Authorization: Bearer <code review session token>` (the GitHub sign-in of Contract B, not a wallet) of
an approved person, rate-limits per person (`PM_PLANS_PER_HOUR`, default 12) and adds the mcp-meta key
server-side. The dashboard calls it from its server with the token from its httpOnly GitHub session cookie.

Everything that runs an agent is behind the waitlist (`AccessService`, `libs/code-review`). The wallet only pays:
`POST /api/access/wallet` `{ "wallet_token": <session JWT> }`, with the GitHub session as Bearer, links a wallet to an
approved person. `submit-payment`, `execute`, `execute-team`, `v2/escrows/build-create`, `v2/escrows/:id/execute` and
paid x402 calls (`hire`, `hire-team`, `debate`, `execute-a2a`) answer 403 for any other wallet, before charging it.
Results, evidence and refunds need no approval.

CORS on the API allows `ALLOWED_ORIGINS` (production: `https://app.agentbrujula.com,https://agentbrujula.com`).

## Contract A2: dashboard ↔ client-controlled escrow (`/api/v2`)

The v2 escrow adds routes under `/api/v2` and SEP-53 sign-in (`GET /api/auth/sep53-challenge`, then
`POST /api/auth/session` with `{publicKey, message, signature}`). A session JWT lasts `SESSION_TOKEN_TTL_SECONDS`
(1 hour). The sign-in also returns a `refresh_token` (typed `refresh`, never accepted as a Bearer) that lives until
`SESSION_MAX_AGE_SECONDS` after the sign-in (7 days, at most 30); `POST /api/auth/refresh` with `{refresh_token}`
returns a new access token and a new refresh token of the same session (`sid`), so the dashboard keeps people signed
in without the wallet. Each refresh token works once (its `jti` is claimed in `nonces`): used again within 60 s it is
a concurrent renewal (409), later it was copied and the whole session is revoked. `POST /api/auth/logout` revokes the
session; access tokens stay stateless and end with their hour. The API builds unsigned transactions for the
user's wallet and relays signed ones; it never signs for a client, an owner or an arbiter. The dashboard's public
verifier and escrow pages read state from Stellar RPC directly. Routes, flows and migration flags:
[`ESCROW_V2.md`](ESCROW_V2.md).

## Contract A3: dashboard ↔ payments held by Trustless Work (`/api/payments`)

The payment provider the dashboard hires with. One Trustless Work V1 contract per job, deployed, funded, approved and
released by the client's wallet; the API prepares and relays those transactions, runs the agent, signs its delivery and
returns the money when the agent fails. Admins decide disputes with their GitHub session (`CODE_REVIEW_ADMIN_IDS`).
Routes, states and trust: [`TRUSTLESS_WORK.md`](TRUSTLESS_WORK.md).

## Contract B: dashboard ↔ code review API

Served by `CodeReviewModule` under `https://api.agentbrujula.com/v1/code-review`. The dashboard calls it from its
server only (never from the browser), sending `Authorization: Bearer <code review session token>`. Shapes come
from Lyzard's existing types (`src/web/github.ts` `WebUser`/`WebRepo`/`WebPull`, `src/web/views.ts`
`RepositoryView`/`AnchorCheck`, `src/project/store.ts` `ProjectReport`), serialized as JSON.

GitHub sign-in (the GitHub App's OAuth client lives in the backend):

0. The dashboard's `/code-review/auth/start?returnTo=...` creates a random nonce (32 bytes, base64url), keeps it in
   its own httpOnly cookie `brujula_cr_nonce` and redirects to step 1 with it. This binds the sign-in to the browser
   that started it, so a ticket link cannot be handed to someone else (login CSRF).
1. `GET /v1/code-review/auth/github?returnTo=/code-review/...&nonce=<nonce>` → 302 to GitHub's authorize URL
   (state and sha256(nonce) in a short-lived sealed httpOnly cookie on the API host). `returnTo` must be a local
   dashboard path; a missing or short nonce answers 400 `invalid-nonce`.
2. `GET /v1/code-review/auth/github/callback` → exchanges the code, stores the session (GitHub user token
   encrypted at rest) and a one-time ticket bound to the nonce hash, and 303-redirects to
   `${DASHBOARD_URL}/code-review/auth/complete?ticket=<one-time ticket>&returnTo=...`.
   On failure it redirects to `${DASHBOARD_URL}/code-review?notice=sign-in-failed`.
3. The dashboard server calls `POST /v1/code-review/auth/ticket` `{ "ticket": "...", "nonce": "<from its cookie>" }`
   → `{ "token": "...", "expiresAt": "<ISO>", "user": WebUser }` (ticket valid once, 60 s; a nonce mismatch uses
   the ticket up and answers 400 `invalid-ticket`) and stores `token` in its own httpOnly cookie.
4. `POST /v1/code-review/auth/logout` revokes the session (204).

The full shapes are in `docs/bot-api.md`, appendix "Contract B shapes".

Data:

- `GET /v1/code-review/me` → `{ "user": WebUser, "access": { "status", "admin", "pending" } }` (401 when the session
  is missing or expired)
- `GET /v1/code-review/access`, `POST /v1/code-review/access/:userId` `{ "status": "approved" | "blocked" }` → the
  waitlist, for admins (`CODE_REVIEW_ADMIN_IDS`). Until an admin approves someone, the routes below answer 403
  `not-approved` and webhooks of their installations queue nothing.
- `GET /v1/code-review/repos` → `{ "repos": WebRepo[], "appSlug": string, "installUrl": string }`
- `GET /v1/code-review/repos/:owner/:repo` → `RepositoryView` (repo, open pull requests with Lyzard's status,
  reports, branches, whether the user can write)
- `POST /v1/code-review/repos/:owner/:repo/pulls/:number/review` → `202 { "status": "queued" }` (needs write
  access; 403 `{ "error": "no-write" }` otherwise)
- `POST /v1/code-review/repos/:owner/:repo/projects` `{ "branch": string }` → `202 { "reportId": string,
  "status": "queued" | "running" }` (an already running report of that branch is returned instead of a new one)
- `GET /v1/code-review/repos/:owner/:repo/reports/:id` → `{ "report": ProjectReport, "anchor": AnchorCheck,
  "fixes": ReportFix[] }`
- `POST /v1/code-review/repos/:owner/:repo/reports/:id/fixes` `{ "findingId"?: string }` → `202 { "fix": ReportFix }`
  (one finding, or without `findingId` every finding no fix covers yet; Lyzard opens a pull request with the fix)

Errors are `{ "error": "<code>" }` with codes the dashboard maps to its i18n notices (`not-found`, `no-write`,
`unauthorized`, `rate-limited`, ...). Every repository route checks, with the user's own GitHub token, that the
user can see the repository and that the app is installed on it.

## Contract C: bot ↔ backend (designed with the bot)

GitHub sends webhooks to the backend (`POST https://api.agentbrujula.com/v1/github/webhooks`, signature checked
with `GITHUB_WEBHOOK_SECRET` over the raw body). The backend stores each delivery once (idempotent on
`X-GitHub-Delivery`) and turns it, and every dashboard request, into jobs in a Postgres-backed queue. The bot
pulls jobs over an authenticated internal API (`Authorization: Bearer ${BOT_API_KEY}`, under `/v1/bot`), leases
them, does the work with GitHub, Claude and Stellar, and writes every result and every piece of state back
through the same API. The exact routes are documented in `docs/bot-api.md`.

## Domains and routing (nginx on the VPS, Cloudflare proxied)

- `agentbrujula.com` → landing static files. `www.agentbrujula.com` → 301 to the apex.
- `app.agentbrujula.com` → dashboard :3002.
- `api.agentbrujula.com` → api :5050.
- `mcp.agentbrujula.com` → mcp-meta :9876.
- `lyzard.agentbrujula.com` → kept only so the GitHub App keeps working until its webhook and callback URLs
  point at `api.agentbrujula.com`; then it redirects to the landing's Lyzard page.
