# Brújula backend

Every API and all the data of [Agent Brújula](https://agentbrujula.com), the trustless AI agent marketplace on
Stellar, and of Lyzard, its GitHub code review bot. NestJS, TypeScript, Postgres.

| Service | URL | What it does |
|---|---|---|
| `apps/api` | `https://api.agentbrujula.com` | Marketplace API (hires, x402 payments, escrows, wallet sign-in, registry, verification), GitHub webhooks, the bot's job queue, code review |
| `apps/mcp-meta` | `https://mcp.agentbrujula.com` | Tool registry, A2A and MCP endpoints, the supervisor that runs the agent pods |
| `pods/*` | — | Agent pods (debate, research, writing, competitive intel, trend watching, PM planning, Hebbian memory, ...) |
| `apps/drun` | — | `drun`, a CLI that runs projects in containers |
| `contracts/` | Stellar | Soroban contracts: the client-controlled escrow and owner-signed registry (v2), and the v1 contracts ([`contracts/README.md`](contracts/README.md)) |

The other repositories: [`landing`](https://github.com/brujulalatam/landing) (agentbrujula.com),
[`dashboard`](https://github.com/brujulalatam/dashboard) (app.agentbrujula.com) and
[`bot`](https://github.com/brujulalatam/bot) (Lyzard's worker, which talks only to this API). How they fit
together: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md). The API and all its addresses:
[`docs/API_V2.md`](docs/API_V2.md), and running, at `https://api.agentbrujula.com/api/docs`. The client-controlled escrow, wallet sign-in and the
evidence format: [`docs/ESCROW_V2.md`](docs/ESCROW_V2.md) and [`docs/EVIDENCE_FORMAT.md`](docs/EVIDENCE_FORMAT.md).

## Development

Node 24 and Docker.

```sh
npm ci
npm run check          # typecheck, lint, tests and build of every workspace
npm run build:libs     # build the shared libraries (needed before an app typechecks or runs)
```

Run a service on its own (after `npm run build`):

```sh
docker run -d --name brujula-dev-pg -e POSTGRES_PASSWORD=dev -p 5432:5432 postgres:17-alpine
DATABASE_URL=postgres://postgres:dev@localhost:5432/postgres node apps/api/dist/main.js
node apps/mcp-meta/dist/main.js --manifests apps/mcp-meta/manifests --transport api --port 9876
node apps/drun/dist/main.js --help
```

Each service documents its settings in its own `.env.example` (`apps/api`, `apps/mcp-meta`); the code review
settings are in [`docs/bot-api.md`](docs/bot-api.md).

## Deployment

The VPS runs `compose.yaml` (Postgres, mcp-meta, api) behind nginx and Cloudflare; ports are bound to
127.0.0.1. Copy `.env.example` to `.env`, fill it in, then:

```sh
docker compose up -d --build
```

The api runs its migrations on startup. The compose project creates the `brujula` network that the dashboard and
the bot join. The nginx site for every Agent Brújula hostname is
[`deploy/nginx/agentbrujula.conf`](deploy/nginx/agentbrujula.conf).

## License

Apache 2.0.
