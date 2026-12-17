import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DockerfileGenerator } from '@/build/dockerfile';
import { Version } from '@/mcp/protocol';
import { parseManifest, manifestVersionedSlug } from '@/registry/manifest';
import { goFsError } from '@/registry/registry';

/** Where CLI text goes. Defaults to the process streams; tests capture it. */
export interface CliOutput {
  out(text: string): void;
  err(text: string): void;
}

export const processOutput: CliOutput = {
  out: (text) => void process.stdout.write(text),
  err: (text) => void process.stderr.write(text),
};

/** A CLI subcommand (Go: cli.Command). */
export interface Command {
  name(): string;
  description(): string;
  usage(): string;
  run(args: string[]): void | Promise<void>;
}

/** Returned when -h/-help is passed to a flag set that does not define it (Go: flag.ErrHelp). */
export class FlagHelpError extends Error {
  constructor() {
    super('flag: help requested');
  }
}

type FlagKind = 'string' | 'bool' | 'int';

interface FlagDef {
  kind: FlagKind;
  usage: string;
  defValue: string;
  value: string | boolean | number;
}

const BOOL_TRUE = new Set(['1', 't', 'T', 'TRUE', 'true', 'True']);
const BOOL_FALSE = new Set(['0', 'f', 'F', 'FALSE', 'false', 'False']);

/** strconv.ParseInt(s, 0, 64) for the common forms. */
function parseGoInt(s: string): number | undefined {
  const clean = s.replace(/_/g, '');
  let m: RegExpExecArray | null;
  if ((m = /^([+-]?)0[xX]([0-9a-fA-F]+)$/.exec(clean))) return Number(`${m[1]}1`) * parseInt(m[2], 16);
  if ((m = /^([+-]?)0[bB]([01]+)$/.exec(clean))) return Number(`${m[1]}1`) * parseInt(m[2], 2);
  if ((m = /^([+-]?)0[oO]?([0-7]+)$/.exec(clean))) return Number(`${m[1]}1`) * parseInt(m[2], 8);
  if (/^[+-]?\d+$/.test(clean)) return parseInt(clean, 10);
  return undefined;
}

/**
 * A small port of Go's flag.FlagSet with ContinueOnError: `-x`, `--x`, `-x=v`, `-x v`, bool flags without values,
 * parsing stops at the first non-flag argument or `--`. Errors print the message and the usage to the error stream.
 */
export class FlagSet {
  private readonly flags = new Map<string, FlagDef>();
  private rest: string[] = [];

  constructor(
    private readonly setName: string,
    private readonly output: CliOutput,
  ) {}

  string(name: string, def: string, usage: string): void {
    this.flags.set(name, { kind: 'string', usage, defValue: def, value: def });
  }

  bool(name: string, def: boolean, usage: string): void {
    this.flags.set(name, { kind: 'bool', usage, defValue: String(def), value: def });
  }

  int(name: string, def: number, usage: string): void {
    this.flags.set(name, { kind: 'int', usage, defValue: String(def), value: def });
  }

  getString(name: string): string {
    return String(this.flags.get(name)?.value ?? '');
  }

  getBool(name: string): boolean {
    return this.flags.get(name)?.value === true;
  }

  getInt(name: string): number {
    return Number(this.flags.get(name)?.value ?? 0);
  }

  args(): string[] {
    return [...this.rest];
  }

  nArg(): number {
    return this.rest.length;
  }

  arg(i: number): string {
    return this.rest[i] ?? '';
  }

  parse(args: string[]): void {
    let rest = [...args];
    for (;;) {
      if (rest.length === 0) break;
      const s = rest[0];
      if (s.length < 2 || s[0] !== '-') break;
      let numMinuses = 1;
      if (s[1] === '-') {
        numMinuses++;
        if (s.length === 2) {
          rest = rest.slice(1);
          break;
        }
      }
      let name = s.slice(numMinuses);
      if (name.length === 0 || name[0] === '-' || name[0] === '=') this.fail(`bad flag syntax: ${s}`);
      rest = rest.slice(1);
      let hasValue = false;
      let value = '';
      const eq = name.indexOf('=');
      if (eq > 0) {
        value = name.slice(eq + 1);
        hasValue = true;
        name = name.slice(0, eq);
      }
      const flag = this.flags.get(name);
      if (!flag) {
        if (name === 'help' || name === 'h') {
          this.printUsage();
          throw new FlagHelpError();
        }
        this.fail(`flag provided but not defined: -${name}`);
      }
      if (flag.kind === 'bool') {
        if (hasValue) {
          if (BOOL_TRUE.has(value)) flag.value = true;
          else if (BOOL_FALSE.has(value)) flag.value = false;
          else this.fail(`invalid boolean value ${JSON.stringify(value)} for -${name}: parse error`);
        } else {
          flag.value = true;
        }
        continue;
      }
      if (!hasValue && rest.length > 0) {
        hasValue = true;
        value = rest[0];
        rest = rest.slice(1);
      }
      if (!hasValue) this.fail(`flag needs an argument: -${name}`);
      if (flag.kind === 'int') {
        const n = parseGoInt(value);
        if (n === undefined) this.fail(`invalid value ${JSON.stringify(value)} for flag -${name}: parse error`);
        flag.value = n;
      } else {
        flag.value = value;
      }
    }
    this.rest = rest;
  }

  private fail(message: string): never {
    this.output.err(message + '\n');
    this.printUsage();
    throw new Error(message);
  }

  /** Go's default FlagSet usage: "Usage of <name>:" plus PrintDefaults. */
  printUsage(): void {
    let text = `Usage of ${this.setName}:\n`;
    for (const name of [...this.flags.keys()].sort()) {
      const f = this.flags.get(name)!;
      let line = `  -${name}`;
      const typeName = f.kind === 'bool' ? '' : f.kind;
      if (typeName) line += ` ${typeName}`;
      line += line.length <= 4 ? '\t' : '\n    \t';
      line += f.usage.replaceAll('\n', '\n    \t');
      const isZero = (f.kind === 'bool' && f.defValue === 'false') || (f.kind === 'string' && f.defValue === '') || (f.kind === 'int' && f.defValue === '0');
      if (!isZero) line += f.kind === 'string' ? ` (default ${JSON.stringify(f.defValue)})` : ` (default ${f.defValue})`;
      text += line + '\n';
    }
    this.output.err(text);
  }
}

/** mkdir -p with 0755 (Go: ensureDir). */
export function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o755 });
}

/** Writes a file with 0644 (Go: writeFile). */
export function writeFile(file: string, content: string): void {
  writeFileSync(file, content, { mode: 0o644 });
}

/** Builds a container image for the tool (today: prints the generated Dockerfile and the docker commands). */
export class BuildCommand implements Command {
  constructor(private readonly io: CliOutput = processOutput) {}

  name(): string {
    return 'build';
  }

  description(): string {
    return 'Build container image for the tool';
  }

  usage(): string {
    return `mcp-meta build - Build container image

USAGE:
    mcp-meta build [options]

OPTIONS:
    --manifest <FILE>    Manifest file (default: ./mcp-meta.yaml)
    --tag <TAG>          Image tag (default: from manifest version)
    --push               Push image to registry after build
    -h, --help           Print help
`;
  }

  run(args: string[]): void {
    const fs = new FlagSet('build', this.io);
    fs.string('manifest', './mcp-meta.yaml', 'Manifest file');
    fs.string('tag', '', 'Image tag');
    fs.bool('push', false, 'Push image to registry');
    fs.string('output', '', 'Write Dockerfile to file (default: print to stdout)');
    fs.bool('help', false, 'Print help');
    fs.bool('h', false, 'Print help');
    fs.parse(args);

    if (fs.getBool('help') || fs.getBool('h')) {
      this.io.out(this.usage());
      return;
    }

    const manifestPath = fs.getString('manifest');
    let data: Buffer;
    try {
      data = readFileSync(manifestPath);
    } catch (err) {
      throw new Error(`failed to read manifest: ${goFsError(err)}`, { cause: err });
    }
    let manifest;
    try {
      manifest = parseManifest(data);
    } catch (err) {
      throw new Error(`failed to parse manifest: ${(err as Error).message}`, { cause: err });
    }

    let dockerfile: string;
    try {
      dockerfile = new DockerfileGenerator().generate(manifest);
    } catch (err) {
      throw new Error(`failed to generate Dockerfile: ${(err as Error).message}`, { cause: err });
    }

    const outputDockerfile = fs.getString('output');
    if (outputDockerfile !== '') {
      try {
        writeFileSync(outputDockerfile, dockerfile, { mode: 0o644 });
      } catch (err) {
        throw new Error(`failed to write Dockerfile: ${goFsError(err)}`, { cause: err });
      }
      this.io.out(`Dockerfile written to ${outputDockerfile}\n`);
    } else {
      this.io.out('Generated Dockerfile:\n---\n');
      this.io.out(dockerfile);
      this.io.out('---\n');
    }

    let tag = fs.getString('tag');
    if (tag === '') {
      // Same quirk as Go: without a namespace the tag keeps the "@version" of the versioned slug.
      tag = path.posix.basename(manifestVersionedSlug(manifest));
      if (manifest.metadata.namespace) tag = `${manifest.metadata.namespace}/${manifest.metadata.name}`;
      tag += manifest.metadata.version ? `:${manifest.metadata.version}` : ':latest';
    }

    this.io.out(`\nImage tag: ${tag}\n`);
    this.io.out('\nTo build the image, run:\n');
    this.io.out(`  docker build -t ${tag} .\n`);
    if (fs.getBool('push')) {
      this.io.out('\nTo push the image after building:\n');
      this.io.out(`  docker push ${tag}\n`);
    }
  }
}

/** Development mode (a stub in Go too). */
export class DevCommand implements Command {
  constructor(private readonly io: CliOutput = processOutput) {}

  name(): string {
    return 'dev';
  }

  description(): string {
    return 'Run tool in development mode';
  }

  usage(): string {
    return `mcp-meta dev - Run tool in development mode

USAGE:
    mcp-meta dev [options]

OPTIONS:
    --manifest <FILE>    Manifest file (default: ./mcp-meta.yaml)
    --port <PORT>        Port for SSE transport (default: 3000)
    -h, --help           Print help

DESCRIPTION:
    Runs the tool locally with hot-reload support. The tool is started
    as a subprocess and can be tested interactively.
`;
  }

  run(args: string[]): void {
    const fs = new FlagSet('dev', this.io);
    fs.string('manifest', './mcp-meta.yaml', 'Manifest file');
    fs.int('port', 3000, 'Port for SSE transport');
    fs.bool('help', false, 'Print help');
    fs.bool('h', false, 'Print help');
    fs.parse(args);

    if (fs.getBool('help') || fs.getBool('h')) {
      this.io.out(this.usage());
      return;
    }

    const port = fs.getInt('port');
    this.io.out('Starting development server...\n');
    this.io.out(`  Manifest: ${fs.getString('manifest')}\n`);
    this.io.out(`  Port: ${port}\n`);
    this.io.out('\n');
    this.io.out('Dev command not yet fully implemented.\n');
    this.io.out(`Use 'mcp-meta --manifests . --transport sse --port ${port} ' for now.\n`);
  }
}

/** Marketplace publish (a stub in Go too). */
export class PublishCommand implements Command {
  constructor(private readonly io: CliOutput = processOutput) {}

  name(): string {
    return 'publish';
  }

  description(): string {
    return 'Publish tool to marketplace';
  }

  usage(): string {
    return `mcp-meta publish - Publish tool to marketplace

USAGE:
    mcp-meta publish [options]

OPTIONS:
    --manifest <FILE>    Manifest file (default: ./mcp-meta.yaml)
    --dry-run            Validate without publishing
    --env <ENV>          Target environment: staging, production (default: production)
    -h, --help           Print help

DESCRIPTION:
    Validates the manifest, builds the container image, and publishes
    the tool to the mcp-tools.io marketplace.
`;
  }

  run(args: string[]): void {
    const fs = new FlagSet('publish', this.io);
    fs.string('manifest', './mcp-meta.yaml', 'Manifest file');
    fs.bool('dry-run', false, 'Validate without publishing');
    fs.string('env', 'production', 'Target environment');
    fs.bool('help', false, 'Print help');
    fs.bool('h', false, 'Print help');
    fs.parse(args);

    if (fs.getBool('help') || fs.getBool('h')) {
      this.io.out(this.usage());
      return;
    }

    this.io.out('Publishing tool to marketplace...\n');
    this.io.out(`  Manifest: ${fs.getString('manifest')}\n`);
    this.io.out(`  Environment: ${fs.getString('env')}\n`);
    if (fs.getBool('dry-run')) this.io.out('  Mode: dry-run\n');
    this.io.out('\n');
    this.io.out('Publish command not yet implemented.\n');
    this.io.out('Marketplace API integration coming soon.\n');
  }
}

/** Marketplace authentication (a stub in Go too). */
export class AuthCommand implements Command {
  constructor(private readonly io: CliOutput = processOutput) {}

  name(): string {
    return 'auth';
  }

  description(): string {
    return 'Authenticate with marketplace';
  }

  usage(): string {
    return `mcp-meta auth - Authenticate with marketplace

USAGE:
    mcp-meta auth <subcommand>

SUBCOMMANDS:
    login      Log in to the marketplace
    logout     Log out
    status     Show authentication status

EXAMPLES:
    mcp-meta auth login
    mcp-meta auth status
`;
  }

  run(args: string[]): void {
    if (args.length === 0) {
      this.io.out(this.usage());
      return;
    }
    const subcommand = args[0];
    switch (subcommand) {
      case 'login':
        this.io.out('Opening browser for authentication...\n\nAuth login not yet implemented.\n');
        this.io.out('OAuth integration with mcp-tools.io coming soon.\n');
        break;
      case 'logout':
        this.io.out('Logging out...\nAuth logout not yet implemented.\n');
        break;
      case 'status':
        this.io.out('Authentication status:\n  Not logged in\n\n');
        this.io.out("Run 'mcp-meta auth login' to authenticate.\n");
        break;
      case '-h':
      case '--help':
      case 'help':
        this.io.out(this.usage());
        break;
      default:
        throw new Error(`unknown auth subcommand: ${subcommand}\n\n${this.usage()}`);
    }
  }
}

/** Shows the mcp-meta version; bump/set are stubs in Go too. */
export class VersionCommand implements Command {
  constructor(private readonly io: CliOutput = processOutput) {}

  name(): string {
    return 'version';
  }

  description(): string {
    return 'Show or manage version';
  }

  usage(): string {
    return `mcp-meta version - Show or manage version

USAGE:
    mcp-meta version [subcommand]

SUBCOMMANDS:
    (none)     Show mcp-meta version
    bump       Bump manifest version (patch, minor, major)
    set        Set specific version

EXAMPLES:
    mcp-meta version
    mcp-meta version bump patch
    mcp-meta version bump minor
    mcp-meta version set 2.0.0
`;
  }

  run(args: string[]): void {
    if (args.length === 0) {
      this.io.out(`mcp-meta ${Version}\n`);
      return;
    }
    const subcommand = args[0];
    switch (subcommand) {
      case 'bump': {
        if (args.length < 2) throw new Error('bump type required: patch, minor, or major');
        const bumpType = args[1];
        if (bumpType !== 'patch' && bumpType !== 'minor' && bumpType !== 'major') {
          throw new Error(`invalid bump type: ${bumpType} (must be patch, minor, or major)`);
        }
        this.io.out(`Bumping ${bumpType} version...\nVersion bump not yet implemented.\n`);
        break;
      }
      case 'set': {
        if (args.length < 2) throw new Error('version required');
        this.io.out(`Setting version to ${args[1]}...\nVersion set not yet implemented.\n`);
        break;
      }
      case '-h':
      case '--help':
      case 'help':
        this.io.out(this.usage());
        break;
      default:
        throw new Error(`unknown version subcommand: ${subcommand}\n\n${this.usage()}`);
    }
  }
}
