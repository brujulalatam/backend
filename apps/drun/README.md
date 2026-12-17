# drun

drun runs your code inside Docker containers with as little setup as possible. It keeps one container
per project (and per git branch), sets up the environment from a `.drun.yaml` file or a language preset,
and lets you run commands, scripts, snapshots and remote jobs in it.

This package is the TypeScript port of the original Go CLI. It is built with NestJS and nest-commander.
Every command, flag, default, config field, preset and error message works as before. The few
differences are listed under [Differences from the Go CLI](#differences-from-the-go-cli).

## Install

drun needs Node.js 22.12+ and a Docker-compatible engine: Docker Desktop (socket, or the named pipe on
Windows), Docker Engine, OrbStack, Colima or anything reachable through `DOCKER_HOST`.

From the backend workspace root:

```sh
npm install
npm run build:libs
npm run build -w apps/drun
node apps/drun/dist/main.js --help

# or put `drun` on your PATH
npm link -w apps/drun
drun --help
```

The runtime is detected in this order: `DOCKER_HOST`, the OrbStack, Colima and Docker Desktop sockets
(`/var/run/docker.sock`), then on Windows the Docker Desktop named pipe `//./pipe/docker_engine`. With no
runtime, the commands that need one fail with `Error: no container runtime available`.

## Quick start

```sh
cd my-go-project
drun init               # writes .drun.yaml for the detected language
drun run go test ./...  # creates the container on first use, then execs into it
drun run                # interactive shell
drun test               # every script in .drun.yaml is also a top-level command
```

You do not need a `.drun.yaml`. If there isn't one, drun picks a preset from the project files: `go.mod`
→ go, `Cargo.toml` → rust, `package.json` → node, `pyproject.toml`/`requirements.txt`/`setup.py`/`Pipfile`
→ python, `*.odin` → odin.

## Commands

| Command | Description |
| --- | --- |
| `drun run [command] [args...]` | Run a command in the project container (no command: interactive shell). Flags: `--shell`, `-i/--interactive`, `-d/--detach`, `-u/--user`, `-w/--workdir`, `--setup`. Flags after the command go to the command itself. |
| `drun build` | Build the container environment. Flags: `--dry-run`, `--rebuild`, `--no-cache`. |
| `drun init` | Write a `.drun.yaml` for the detected language (`-f/--force` overwrites it). |
| `drun scripts [name] [args...]` | List scripts or run one (`-l/--list`, `--setup`). |
| `drun <script> [args...]` | Every script in the config is also a command (`drun test`, `drun dev`, ...). |
| `drun ps` | List containers and services (`-a/--all`, `-q/--quiet`). |
| `drun services` | Show detailed service discovery (containers, compose services, ports). |
| `drun status` | Show the health of the project container. |
| `drun stop` | Stop the project container. |
| `drun diff` | Show the project container's drift from its baseline. |
| `drun env list`, `drun env prune` | List or remove the per-branch environments. |
| `drun snapshot create <name>` | Commit the container to a snapshot image (`-m/--comment`). |
| `drun snapshot list` (`ls`), `restore <name>`, `delete <name>` (`rm`) | Manage snapshots. |
| `drun snapshot export <name>` (`-o/--output`), `import <file>` (`-n/--name`) | Move snapshots between machines. |
| `drun cleanup` | Clean up orphaned processes (`--restart`, `-f/--force`). |
| `drun cleanup prune` | Remove idle containers (`--images`, `--networks`, `--all`). |
| `drun prune` | Remove all drun containers (`--all` also removes images). |
| `drun debug` | Interactive debug REPL for the project container. |
| `drun lsp start [server]` (`-d/--detach`), `lsp status`, `lsp stop` | Manage the LSP/DAP services from the `dev:` config. Prints JSON. |
| `drun pathmap <path>` | Translate container paths to host paths (`-r/--reverse` for host to container, `--json`). |
| `drun remote add <name> <host>` | Register an SSH Docker host (`-u/--user`, `-p/--port` (default 22), `-k/--key`, `--docker-host`). |
| `drun remote list` (`ls`), `remove <name>` (`rm`), `test <name>` | Manage remote hosts. |
| `drun remote sync` | rsync the project to a remote host (`-r/--remote`, `-P/--path`, `-x/--exclude`, `--delete`, `--dry-run`). |
| `drun remote run [command...]` | Run a command on a remote host (`-r/--remote`, `-P/--path`, `--sync`). |
| `drun help [command]` | Help for any command (same as `--help`). |

### Global flags

These work on every command and in any position:

```
      --config string        Config file path (a .drun.yaml file or a project directory)
      --dev                  Enable dev mode (expose LSP/DAP ports)
  -e, --env stringArray      Set env var (repeatable)
      --host-network         Use host network
      --image string         Override image
      --network stringArray  Join network (repeatable)
      --no-cache             Disable all caching
  -p, --port stringArray     Expose port (repeatable)
  -q, --quiet                Quiet output
      --rebuild              Rebuild image
      --runtime string       Runtime backend: docker, sandbox, vz (macOS), firecracker (Linux)
      --sandbox              Enable sandbox mode
  -v, --verbose              Verbose output
      --version              Print the version
```

If a command has a local flag with the same name as a global one (for example `-q` on `ps` or `-p` on
`remote add`), the local flag wins, as in Cobra.

### Exit codes

- `0`: success, including help output.
- `1`: drun error. It prints `Error: <message>` to stderr.
- Otherwise: `drun run` and the script commands exit with the exit code of the command in the container.

Ctrl+C (SIGINT) and SIGTERM cancel the running operation (image pull, container start, exec).

## Configuration: `.drun.yaml`

drun loads `.drun.yaml` from the project directory (`.drun.yml`, `drun.yaml` and `drun.yml` also work). If a preset matches the project,
the preset loads first and your file is merged on top of it. `${VAR}` placeholders in `image`, `env` and
mount sources are expanded from the environment. `${HOME}` falls back to your home directory.

```yaml
image: "python:3.12-slim"        # base image (or use dockerfile / dockerfile_inline / setup)
workdir: "/workspace"            # default: /workspace

# Only one of dockerfile, dockerfile_inline and setup may be set.
# dockerfile: "Dockerfile"
# dockerfile_inline: |
#   FROM alpine
setup:
  packages: [git, make]          # installed with the image's package manager
  run:                           # extra build commands
    - "curl -fsSL https://example.com/install.sh | sh"
  deps:
    command: "pip install -r requirements.txt"
    triggers: ["requirements.txt"]   # re-run when these files change
  steps:                         # cached build graph
    - name: tools
      run: "pip install ruff"
      depends_on: []
      invalidate_on: ["pyproject.toml"]
      cache: true

mounts:
  - source: "."                  # relative to the project; ~ expands to your home directory
    target: "/workspace"
  - source: "${HOME}/.cache/pip"
    target: "/root/.cache/pip"
    readonly: false

ports: ["5000", "8080:80", "0.0.0.0:3000:3000", "5353:53/udp"]   # see "Published ports"
env:
  - "PYTHONUNBUFFERED=1"

network:
  mode: bridge                   # bridge | host | none
  join: ["shared-net"]
  aliases: ["api"]

resources:
  memory: "2g"
  cpus: "2"
  pids: 512

process:                         # defaults shown
  init: true
  kill_on_exit: true
  grace_period: "5s"
  cleanup_orphans: true
  orphan_timeout: "30s"

isolation:
  mode: branch                   # default: one container per git branch
  shared_cache: true

idle_timeout: "30m"
watch_files: ["requirements.txt"]

sandbox:
  enabled: false
  network: false
  readonly_root: true
  mount_mode: "ro"
  seccomp_profile: ""
  timeout: "10m"

dev:                             # used by --dev and `drun lsp`
  lsp: { name: pylsp, command: "pylsp --tcp --host 0.0.0.0 --port 5678", port: 5678 }
  dap: { name: debugpy, command: "python -m debugpy --listen 0.0.0.0:5679 --wait-for-client", port: 5679 }

scripts:
  dev:
    command: "flask run --host=0.0.0.0"
    description: "Run development server"
    ports: ["5000:5000"]
    env: ["FLASK_DEBUG=1"]
    workdir: "/workspace"
  check:
    description: "Lint and test"
    composite: [lint, test]      # runs other scripts in order
```

### Published ports

Every entry in `ports:` is `container`, `host:container` or `ip:host:container`, with an optional `/tcp`
(the default) or `/udp`. Ranges such as `8080-8090:80-90` work too.

**drun publishes ports on `127.0.0.1` by default.** Only processes on your machine can reach them. To
expose a port on other interfaces, write the address yourself: `0.0.0.0:3000:3000` for every interface,
or a specific IP. The Go CLI and plain `docker run -p` publish on every interface instead.

With `--dev`, the LSP and DAP ports from the `dev:` section are always published on `127.0.0.1`. Anyone
who can reach a debugger port can run code in the container. If you really need one on the network,
add the port with an address to `ports:` (for example `0.0.0.0:6389:6389`), and drun uses that entry
instead. The global `-p/--port` flag is accepted but not applied, as in Go. Use `ports:` instead.

The built-in presets are in [`assets/presets`](assets/presets) (go, node, python, rust, odin). For full
projects, see [`examples`](examples): c, flask-api, odin, python-script, riscv and zig.

## Library use

The package also exports the runtime API that the Go module offered as `drun/runtime` (mcp-meta uses
it):

```ts
import { newDockerBackend, newSandboxBackend, newRegistry, BackendType } from '@brujula/drun';

const backend = await newDockerBackend(); // DOCKER_HOST, the Windows pipe or the usual sockets
```

`@brujula/drun/runtime` exports only the backend API. The root entry also exports the config `Loader`,
the Docker client and `runCli`.

## Development

From the backend root:

```sh
npm run typecheck -w apps/drun
npx eslint apps/drun
npm run test -w apps/drun
npm run build -w apps/drun

# Docker end-to-end tests (they pull the go/python/node/rust preset images on the first run)
npm run build -w apps/drun
DRUN_INTEGRATION=1 npm run test -w apps/drun
```

The tests that need Docker, a TTY or a specific OS skip themselves when it is missing. The integration
tests remove the containers and snapshot images they create. They leave the pulled base images in place.

## Differences from the Go CLI

- `--config <file>` loads that file as the config of the current directory. Go passed the path to the
  loader as a project directory, so a file path never worked. A directory still works as before.
- `exec` output is demultiplexed into stdout and stderr. Go copied Docker's raw multiplexed stream, so
  frame headers could appear in the output.
- Published ports bind to `127.0.0.1` unless the spec names an address, and the dev-mode LSP/DAP ports
  always bind to `127.0.0.1` (see [Published ports](#published-ports)). Go published everything on
  `0.0.0.0` and silently skipped `ip:host:container` and `/udp` specs. The runtime library does the same:
  a `PortBinding` without `hostIp` binds to `127.0.0.1`.
- The Docker Desktop named pipe is detected on Windows.
- `${HOME}` in config falls back to the OS home directory when the variable is unset (Windows).
- Project locks use an atomic lock directory with an owner PID file, because Node has no `flock`. A
  stale lock is reclaimed after 5 seconds.
- `drun snapshot import <file> --name <name>` really tags the imported image with the new name. Go only
  printed the `Tagged as ...` line.
- The Cobra `completion` command is not ported.
- Boolean flags do not take `--flag=value`.
- As in Go, `drun run -d/--detach` is accepted but does not detach yet: the command runs in the foreground.
- `flag needs an argument` always names the long flag.
