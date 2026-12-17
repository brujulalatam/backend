# Agent pods

Every directory here is one pod: a small Node program that mcp-meta (`apps/mcp-meta`) spawns as a child process and
talks to over stdin/stdout. Each pod is its own workspace package, `@brujula/pod-<name>`, with the same layout as
`apps/mcp-meta` (`package.json`, `tsconfig.json`, `tsconfig.build.json`, `vitest.config.ts`, `@/` → the pod's `src`).

| Pod                  | Package                         | Tools                                                                  |
| -------------------- | ------------------------------- | ---------------------------------------------------------------------- |
| `adr-advocate`       | `@brujula/pod-adr-advocate`       | `argue`, `ping`                                                        |
| `adr-skeptic`        | `@brujula/pod-adr-skeptic`        | `challenge`, `ping`                                                    |
| `adr-decision-maker` | `@brujula/pod-adr-decision-maker` | `decide`, `ping`                                                       |
| `adr-writer`         | `@brujula/pod-adr-writer`         | `write`, `ping`                                                        |
| `adr-moderator`      | `@brujula/pod-adr-moderator`      | `debate`, `ping` (calls the other ADR pods through mcp-meta's HTTP API) |
| `research-agent`     | `@brujula/pod-research-agent`     | `research`, `ping`                                                     |
| `competitive-intel`  | `@brujula/pod-competitive-intel`  | `intel`, `ping`                                                        |
| `content-writer`     | `@brujula/pod-content-writer`     | `write`, `ping`                                                        |
| `trend-watcher`      | `@brujula/pod-trend-watcher`      | `watch`, `ping`                                                        |
| `pm-planner`         | `@brujula/pod-pm-planner`         | `plan`, `revise`, `ping`                                               |
| `hebbian`            | `@brujula/pod-hebbian`            | `search`, `ingest`, `store_finding`, `decay_and_prune`, `graph`, `ping` |
| `kurai`              | `@brujula/pod-kurai`              | `web_search`, `image_search`, `news_search`, `trending_news`, `ping`   |
| `search-supervisor`  | `@brujula/pod-search-supervisor`  | `smart_search`, `ping` (registered as pod `search`)                     |
| `httpcli`            | `@brujula/pod-httpcli`            | `http_get`, `http_post`, `execute_http_file`, `test_mcp_server`, `benchmark`, `ping` (registered as pod `http-tools`) |

The manifests that register them live in `apps/mcp-meta/manifests`.

## Contract

### Entry point

- Build output: `pods/<name>/dist/main.js` (`npm run build -w pods/<name>`).
- Manifest command: `command: ["node", "${PODS_DIR}/<name>/dist/main.js"]`. mcp-meta replaces the literal token
  `${PODS_DIR}` in `spec.command` and `spec.workdir` with `MCP_META_PODS_DIR` (default: the `pods` directory of this
  workspace, resolved from the mcp-meta package). No other `${...}` expansion happens, exactly as in the Go server.
- A literal `node` command runs the same Node binary as mcp-meta (`process.execPath`); set `MCP_META_NODE_BIN` to use
  another one. Any other command is looked up on `PATH`.
- No command-line arguments. The pod reads stdin until EOF and then exits with code 0.

### Process environment

- Environment = an allowlist of mcp-meta's environment + `spec.env` from the manifest (values passed literally, no
  `${...}` expansion) + `POD_REPLICA_ID=<pod>-<replica>` (for example `hebbian-0`). The allowlist holds the OS basics
  (`PATH`, `HOME`, `LANG`, `TMPDIR`, the Windows system variables), proxy/TLS variables (`HTTP(S)_PROXY`, `NO_PROXY`,
  `NODE_EXTRA_CA_CERTS`, `SSL_CERT_*`) and every variable in the table below. `MCP_META_POD_ENV` replaces it
  (comma-separated names, `PREFIX_*` for a prefix, `*` to forward everything as the Go supervisor did). mcp-meta's
  own secrets (`AUTH_PAID_KEY`, `KEYCLOAK_*`, anything else not listed) never reach a pod.
- Pods with `runtimeBackend: docker` (marketplace deploys) get only `spec.env`; the deployer copies
  `OPENROUTER_API_KEY`, `TAVILY_API_KEY`, `MCP_META_URL`, `EMBEDDING_URL`, `LLM_BASE_URL` and `LLM_MODEL` into it.
- Working directory = `spec.workdir` (resolved relative to the manifest file) or mcp-meta's working directory.
- stderr is free-form logging: mcp-meta logs every stderr line at info level (`msg="pod stderr"`) with the pod id.

### Protocol: newline-delimited JSON-RPC 2.0 over stdio

One JSON object per line, UTF-8, `\n`-terminated, in both directions. Lines up to 1 MiB (or the pod's
`maxResponseSize` + 1 KiB when that is larger).

**Tool call (mcp-meta → pod)**

```json
{"jsonrpc":"2.0","id":7,"method":"<tool name>","params":{...}}
```

`method` is the tool name from the manifest (`argue`, `search`, ...). `params` is the tool arguments object as
received by mcp-meta (it can be a JSON string for some callers; the Python-derived pods parse a string param as
JSON). The pod answers with the same `id`:

```json
{"jsonrpc":"2.0","id":7,"result":{...}}
{"jsonrpc":"2.0","id":7,"error":{"code":-32602,"message":"question is required"}}
```

Errors use the JSON-RPC codes: `-32700` parse error, `-32600` invalid request, `-32601` method not found, `-32602`
invalid params, `-32603` internal error, `-32000` pod error. mcp-meta passes a pod's error object through to the
caller unchanged.

**`ping`** — sent at startup by pre-warm (5 s timeout) and every `healthCheck.interval` (default 30 s, 5 s
timeout). Every pod answers `{"status":"ok", ...}` (kurai reports `"degraded"` when its upstream is down); a failed
ping is only logged.

**`shutdown`** — sent when mcp-meta stops a pod. mcp-meta then waits `spec.shutdownTimeout` (default 5 s) for the
process to exit and kills it afterwards (stdin is not closed first, as in Go). Pods behave as their originals did:
`kurai` and `httpcli` (`{"status":"shutting_down"}`) answer and exit; the other pods answer
`-32601 method not found: shutdown` and are killed when `shutdownTimeout` runs out. Every pod also exits with code 0 on
stdin EOF.

**Progress notification (pod → mcp-meta, no `id`)**

```json
{"jsonrpc":"2.0","method":"progress","params":{"agent":"advocate","round":1,"content":"..."}}
```

Forwarded to mcp-meta's global progress bus; `POST /a2a/stream` relays it as `event: progress` while an
`adr-debate` skill runs.

**Inter-pod call (pod → mcp-meta → another pod)**

```json
{"jsonrpc":"2.0","id":10001,"method":"__mcp_meta_call__","params":{"tool":"hebbian.search","args":{...},"contract":{"id":"...","schema_hash":"sha256:...","version":"^1.0.0"}}}
```

mcp-meta resolves `tool` (fully qualified `pod.tool` or a unique short name), checks the optional contract, rejects
circular calls (`-32004`), runs the call with a 30 s deadline and writes the answer back on the pod's stdin with the
same `id`: `{"jsonrpc":"2.0","id":10001,"result":...}` or `{"jsonrpc":"2.0","id":10001,"error":{...}}`. Pod-chosen
ids must not collide with mcp-meta's ids for in-flight calls to that pod; the agent pods use 10001 and up. Errors:
`-32601 unknown method: <m>` for any other pod-initiated method, `-32602 invalid params: ...`, `-32603 inter-pod
calls not configured`, `-32005` contract mismatch.

A pod that is waiting for an inter-pod answer keeps reading stdin: lines that are not the awaited answer are queued
and handled after the current request (requests are processed one at a time, in order).

### Lifecycle

- A pod is `starting` until spawned, then `running`. If it exits while not stopping, it is `crashed`: pending calls
  fail with `pod <id> died while waiting for response` (`-32002` once mapped by the router) and the next call
  recreates the pool (that is the restart policy).
- Replicas: `spec.scaling.minReplicas`/`maxReplicas` (default 1/1), round-robin, optional auto-scaling on
  `targetPending` and latency.
- Timeouts: per tool `timeout`, else `spec.callTimeout` (default 30 s), retried `retry.maxRetries` times
  (default 0) behind a per-pod circuit breaker.

### Environment variables read by the pods

| Variable                   | Pods                                         | Default                                       |
| -------------------------- | -------------------------------------------- | --------------------------------------------- |
| `OPENROUTER_API_KEY`       | all LLM pods                                 | `lm-studio` (sent as the bearer token)        |
| `LLM_BASE_URL`             | all LLM pods                                 | `https://openrouter.ai/api/v1`                |
| `LLM_MODEL`                | ADR pods                                     | `deepseek/deepseek-chat`                      |
| `LLM_MODEL`                | research, intel, writer, trends, pm-planner  | `google/gemini-2.0-flash-001`                 |
| `MCP_META_URL`             | adr-moderator, search-supervisor             | `http://127.0.0.1:9876`                       |
| `AUTH_FREE_KEY`, `MCP_META_API_KEY` | adr-moderator (X-API-Key, first one set) | none (search-supervisor sends no key) |
| `PM_MAX_TOKENS`, `PM_TEMPERATURE`, `PM_MAX_CONTEXT_CHARS`, `PM_MAX_FILE_CHARS` | pm-planner | `8000`, `0.3`, `200000`, `60000` |
| `HEBBIAN_DB_PATH`          | hebbian                                      | `~/.hebbian/knowledge.db` (SQLite)            |
| `DATABASE_URL`             | hebbian (Postgres when `postgres://`)        | none                                          |
| `OPENROUTER_URL`, `HEBBIAN_LLM_MODEL` | hebbian fact extractor            | OpenRouter, `google/gemini-2.0-flash-001`     |
| `KURAI_URL`                | kurai                                        | `http://localhost:8080`                       |
| `TAVILY_API_KEY`, `EMBEDDING_URL`, `SEARCH_QUALITY_THRESHOLD` | search-supervisor | none, `http://localhost:1234/v1`, `0.5` |
| `HTTPCLI_BIN`              | httpcli                                      | first of `http`, `httpcli` on `PATH`          |
| `POD_REPLICA_ID`           | set by mcp-meta                              | `<pod>-<replica>`                             |

Pods need Node 22.13 or newer (`hebbian` uses `node:sqlite`).

## Writing a pod

```ts
// src/main.ts
import { runPod } from '@/pod';

runPod();
```

Keep the request handling in its own modules so Vitest can call it without a process. Read stdin with
`node:readline`, write one `JSON.stringify(response) + '\n'` per answer, and never write anything else to stdout.
