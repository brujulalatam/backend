# Brújula backend

NestJS 12 (ESM, TypeScript 6, Node 24) npm workspaces holding every API and all the data of Agent Brújula. Read
`docs/ARCHITECTURE.md` first: it defines the four repositories (landing, dashboard, backend, bot). `docs/API_V2.md` is
the API they share: its form, who calls it, how to add an endpoint and every address. `docs/bot-api.md` has the rules of
the bot's queue.

## Layout

- `libs/database` (`@brujula/database`) — the shared `pg` pool, Drizzle, and `runMigrations` (one migration set
  per module, table `schema_migrations(module, name)`). Migrations are forward-only: never edit an applied one.
- `libs/http` (`@brujula/http`) — what every endpoint shares: `defineEndpoint`, the one form of the answers and the
  catalogue of codes, limits, the OpenAPI document, the record of operations.
- `libs/code-review` (`@brujula/code-review`) — Lyzard's side: GitHub sign-in, the waitlist, webhooks, the Postgres
  job queue and scheduler, and the resources of the bot and of the code review screens.
- `apps/api` — the HTTP API on :5050. `src/modules/<resource>` is each resource; `src/marketplace` is the engine below
  them (contracts, stores, background work) and knows nothing of HTTP; `src/access` says who may call.
- `apps/mcp-meta` — tool registry, A2A and MCP endpoints and the pod supervisor on :9876 (the port of the Go
  service; same HTTP surface and CLI flags).
- `pods/<name>` (`@brujula/pod-<name>`) — agent pods, spawned by mcp-meta as Node subprocesses speaking
  newline-delimited JSON-RPC over stdio (`pods/README.md`).
- `apps/drun` — the container runner CLI (nest-commander).
- `contracts/` — the marketplace's Soroban contracts (Rust). They are deployed and immutable.

## The API

- Everything is under `/api/v2` and answers `{ status, message, code, data }`. There is no v1.
- **Every endpoint is documented in the same change**: `defineEndpoint` with a summary, a description, each input and
  output with an example, and every code it refuses with. The tests fail when something is missing. Then update the list
  in `docs/API_V2.md` (`UPDATE_DOCS=1 npm test -w apps/api -- src/documentation.test.ts`).
- A resource is one folder with `*.schemas.ts`, `*.interfaces.ts`, `*.docs.ts`, `*.service.ts`, `*.controller.ts` and its
  tests beside them. It has its whole CRUD, or `@UnavailableActions` with the reason.
- Refuse with `new ApiError(code)`. Codes never change their meaning: the dashboard and the bot decide by them.
- Addresses, fields and codes are in English.
- No `try/catch` (lint): `await call().catch(…)` with an early return, or `attempt()` of `@brujula/http`.
- A change that breaks the dashboard or the bot goes together with theirs.

## Rules

- Imports use the `@/` alias of the package that owns the file; across packages import by package name. Relative
  imports fail lint.
- Never `import type` a class that Nest injects through a constructor (decorator metadata needs the value).
- Everything technical is in English.
- Libraries are built before the apps typecheck (`npm run build:libs`); add a workspace to `package.json` in
  dependency order.
- The bot and the dashboard hold no data: anything persistent lives here, behind an API.
- Marketplace tables must stay compatible with the production schema; new tables come with a new migration.
- Pods get an allowlisted environment (`MCP_META_POD_ENV`); never give mcp-meta the orchestrator key, the session
  secret or the code review secrets.
- Run `npm run check` (typecheck, lint, tests, build) before finishing a change.
