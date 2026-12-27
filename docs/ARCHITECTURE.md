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
  libs/http           @brujula/http       what every endpoint shares: form, codes, documentation, limits, operations
  libs/code-review    @brujula/code-review  Lyzard's side of the backend (sign-in, waitlist, webhooks, job queue)
  apps/api            @brujula/api        HTTP API on :5050: one module per resource over the marketplace engine
  apps/mcp-meta       @brujula/mcp-meta   tool registry, A2A + MCP endpoints, pod supervisor on :9876
  apps/drun           @brujula/drun       container runner CLI (nest-commander)
  pods/<name>         @brujula/pod-<name> agent pods spawned by mcp-meta as Node subprocesses
  contracts/          Soroban contracts (Rust; they compile to WASM and stay in Rust)
```

Build: `tsc` + `tsc-alias` per workspace (ESM output, `moduleResolution: Bundler`). Tests: Vitest with
`unplugin-swc` (decorator metadata). Libraries must be built before the apps typecheck (`npm run build:libs`).

## The API

The dashboard and the bot talk only to `https://api.agentbrujula.com/api/v2`. One form of answer, one module per resource,
documented by the API itself: [`API_V2.md`](API_V2.md). CORS allows `ALLOWED_ORIGINS` (production:
`https://app.agentbrujula.com,https://agentbrujula.com`).

mcp-meta is another service with its own surface, the one the Go service had (`/a2a`, `/a2a/stream`,
`/.well-known/agent-card.json`, `/v1/*`, `/health`, `/ready`, `/metrics`), because agents and MCP clients from outside
speak it. Only the API calls it with a paid key.

### The marketplace

- **Payments** (`/payments`, `/disputes`) are how the dashboard hires. One Trustless Work V1 contract per job, deployed,
  funded, approved and released by the client's wallet. The API prepares and relays those transactions, runs the agent,
  signs its delivery and returns the money when the agent fails. States and trust: [`TRUSTLESS_WORK.md`](TRUSTLESS_WORK.md).
- **Escrows** (`/escrows`, `/agents`, `/transactions`) are Brújula's own contracts, where the client also keeps control of
  the money. The registry of agents and their prices lives there: [`ESCROW_V2.md`](ESCROW_V2.md).
- **Hires, teams, debates and messages** (`/hires`, `/teams`, `/debates`, `/messages`) are paid with x402.

Whatever makes an agent work is behind the waitlist. The wallet only pays: a wallet that is not linked to an approved
person gets a 403 before it is charged.

### Code review

The dashboard calls `/github-sessions`, `/people` and `/repositories` from its server only, never from the browser, with the
person's session as Bearer. Every address of a repository checks, with the person's own GitHub token, that they can see
it and that the App is installed on it.

GitHub sign-in (the OAuth client of the GitHub App lives in the backend):

1. The dashboard's `/code-review/auth/start?returnTo=…` creates a random nonce (32 bytes, base64url), keeps it in its own
   httpOnly cookie `brujula_cr_nonce` and redirects to `GET /api/v2/github-sessions/start?nonce=…&returnTo=…`. This ties the
   sign-in to the browser that started it, so nobody can hand their ticket to somebody else (login CSRF).
2. The API seals the state, the return path and the hash of the nonce in a short-lived httpOnly cookie and redirects to
   GitHub. `returnTo` must be a path of the dashboard's `/code-review`.
3. GitHub comes back to `GET /v1/code-review/auth/github/callback`, the address registered in the App. The API saves the
   session (the GitHub token encrypted) and a one-time ticket, and redirects to
   `${DASHBOARD_URL}/code-review/auth/complete?ticket=…&returnTo=…`, or to `/code-review?notice=sign-in-failed`.
4. The dashboard's server sends `POST /api/v2/github-sessions` with `{ ticket, nonce }`, within a minute and once, and keeps
   the token in its own httpOnly cookie. The nonce of another browser uses the ticket up.
5. `DELETE /api/v2/github-sessions/current` signs out.

### The bot

GitHub sends webhooks to `POST https://api.agentbrujula.com/v1/github/webhooks`, signed with `GITHUB_WEBHOOK_SECRET` over
the raw body. The backend saves each delivery once and turns it, and every request of the dashboard, into jobs in
Postgres. The bot leases the jobs from `/api/v2/bot/*` with `BOT_API_KEY`, does the work with GitHub, the model and
Stellar, and writes every result back there. Queue, leases and retries: [`bot-api.md`](bot-api.md).

## Domains and routing (nginx on the VPS, Cloudflare proxied)

- `agentbrujula.com` → landing static files. `www.agentbrujula.com` → 301 to the apex.
- `app.agentbrujula.com` → dashboard :3002.
- `api.agentbrujula.com` → api :5050.
- `mcp.agentbrujula.com` → mcp-meta :9876.
- `lyzard.agentbrujula.com` → kept only so the GitHub App keeps working until its webhook and callback URLs
  point at `api.agentbrujula.com`; then it redirects to the landing's Lyzard page.
