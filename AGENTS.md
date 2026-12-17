# Brújula backend

NestJS 12 (ESM, TypeScript 6, Node 24) npm workspaces holding every API and all the data of Agent Brújula. Read
`docs/ARCHITECTURE.md` first: it defines the four repositories (landing, dashboard, backend, bot) and the contracts
between them. `docs/bot-api.md` is the bot's API (Contract C) and the code review API's shapes (Contract B).

## Layout

- `libs/database` (`@brujula/database`) — the shared `pg` pool, Drizzle, and `runMigrations` (one migration set
  per module, table `schema_migrations(module, name)`). Migrations are forward-only: never edit an applied one.
- `libs/code-review` (`@brujula/code-review`) — Lyzard's side: GitHub webhooks, the Postgres job queue and
  scheduler, the bot API (`/v1/bot/*`) and the dashboard's code review API (`/v1/code-review/*`).
- `apps/api` — the HTTP API on :5050: `MarketplaceModule` (the port of the FastAPI orchestrator; its HTTP surface
  must stay identical), `CodeReviewModule`, `/healthz`.
- `apps/mcp-meta` — tool registry, A2A and MCP endpoints and the pod supervisor on :9876 (the port of the Go
  service; same HTTP surface and CLI flags).
- `pods/<name>` (`@brujula/pod-<name>`) — agent pods, spawned by mcp-meta as Node subprocesses speaking
  newline-delimited JSON-RPC over stdio (`pods/README.md`).
- `apps/drun` — the container runner CLI (nest-commander).
- `contracts/` — the marketplace's Soroban contracts (Rust). They are deployed and immutable.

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
