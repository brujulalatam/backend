import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Cli, createCli } from '@/cli/cli';
import { AuthCommand, BuildCommand, DevCommand, ensureDir, PublishCommand, VersionCommand, writeFile, type CliOutput, type Command } from '@/cli/commands';
import { InitCommand } from '@/cli/init';

/** Captures what a command prints (Go tests let it go to stdout). */
function capture(): CliOutput & { stdout: string; stderr: string } {
  const io = {
    stdout: '',
    stderr: '',
    out(text: string) {
      io.stdout += text;
    },
    err(text: string) {
      io.stderr += text;
    },
  };
  return io;
}

class MockCommand implements Command {
  constructor(
    private readonly cmdName: string,
    private readonly runErr?: Error,
  ) {}
  name(): string {
    return this.cmdName;
  }
  description(): string {
    return 'Test command';
  }
  usage(): string {
    return '';
  }
  run(): void {
    if (this.runErr) throw this.runErr;
  }
}

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(path.join(tmpdir(), 'mcp-meta-cli-'));
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe('Cli (Go: cli/cli_test.go)', () => {
  it('registers every command', () => {
    const cli = createCli(capture());
    for (const name of ['init', 'build', 'dev', 'publish', 'auth', 'version']) expect(cli.isSubcommand(name)).toBe(true);
  });

  it('register adds a command', () => {
    const cli = new Cli(capture());
    cli.register(new MockCommand('test'));
    expect(cli.isSubcommand('test')).toBe(true);
  });

  it.each<[string, string[], boolean, boolean]>([
    ['empty args', [], false, false],
    ['flag arg passes through', ['--manifests', '/path'], false, false],
    ['short flag passes through', ['-m', '/path'], false, false],
    ['unknown command passes through', ['unknown'], false, false],
    ['version command handled', ['version'], true, false],
  ])('run: %s', async (_name, args, handled, wantErr) => {
    const cli = createCli(capture());
    if (wantErr) await expect(cli.run(args)).rejects.toThrow();
    else await expect(cli.run(args)).resolves.toBe(handled);
  });

  it('run rejects when a subcommand fails (handled with an error in Go)', async () => {
    const cli = createCli(capture());
    cli.register(new MockCommand('failing', new Error('file does not exist')));
    await expect(cli.run(['failing'])).rejects.toThrow('file does not exist');
  });

  it.each<[string, boolean]>([
    ['init', true],
    ['build', true],
    ['dev', true],
    ['publish', true],
    ['auth', true],
    ['version', true],
    ['unknown', false],
    ['--help', false],
    ['-m', false],
    ['', false],
  ])('isSubcommand(%j) = %s', (arg, want) => {
    expect(createCli(capture()).isSubcommand(arg)).toBe(want);
  });

  it('printHelp lists the commands in order', () => {
    const io = capture();
    createCli(io).printHelp();
    expect(io.stdout).toContain('mcp-meta - Daemonless MCP tool orchestrator and marketplace CLI\n');
    expect(io.stdout).toContain('    init         Create a new tool project\n');
    expect(io.stdout.indexOf('    init ')).toBeLessThan(io.stdout.indexOf('    version '));
    expect(io.stdout.endsWith("Run 'mcp-meta <command> --help' for more information on a command.\n")).toBe(true);
  });

  it('ensureDir creates nested directories and is idempotent', () => {
    const dir = path.join(tmp, 'subdir', 'nested');
    ensureDir(dir);
    expect(existsSync(dir)).toBe(true);
    expect(() => ensureDir(dir)).not.toThrow();
  });

  it('writeFile writes the content', () => {
    const file = path.join(tmp, 'test.txt');
    writeFile(file, 'hello world');
    expect(readFileSync(file, 'utf8')).toBe('hello world');
  });
});

describe('commands', () => {
  it.each<[string, () => Command]>([
    ['build', () => new BuildCommand(capture())],
    ['dev', () => new DevCommand(capture())],
    ['publish', () => new PublishCommand(capture())],
    ['auth', () => new AuthCommand(capture())],
    ['version', () => new VersionCommand(capture())],
    ['init', () => new InitCommand(capture())],
  ])('%s has a name, description and usage', (name, make) => {
    const cmd = make();
    expect(cmd.name()).toBe(name);
    expect(cmd.description()).not.toBe('');
    expect(cmd.usage()).toContain(name);
  });

  it('build/dev/publish print their usage on --help', () => {
    for (const Cmd of [BuildCommand, DevCommand, PublishCommand]) {
      const io = capture();
      new Cmd(io).run(['--help']);
      expect(io.stdout).toBe(new Cmd(io).usage());
    }
  });

  it('dev and publish stubs run', () => {
    const io = capture();
    new DevCommand(io).run([]);
    expect(io.stdout).toContain("Use 'mcp-meta --manifests . --transport sse --port 3000 ' for now.\n");
    const pub = capture();
    new PublishCommand(pub).run(['--dry-run']);
    expect(pub.stdout).toContain('  Mode: dry-run\n');
    expect(() => new PublishCommand(capture()).run([])).not.toThrow();
  });

  it('flag errors print the message and the Go usage, then throw', () => {
    const io = capture();
    expect(() => new DevCommand(io).run(['--port', 'abc'])).toThrow('invalid value "abc" for flag -port: parse error');
    expect(io.stderr).toContain('Usage of dev:\n');
    expect(io.stderr).toContain('  -port int\n    \tPort for SSE transport (default 3000)\n');
    expect(() => new DevCommand(capture()).run(['--nope'])).toThrow('flag provided but not defined: -nope');
  });

  it('build prints the Dockerfile and the image tag', () => {
    const file = path.join(tmp, 'mcp-meta.yaml');
    writeFileSync(
      file,
      'apiVersion: mcp-meta/v1\nkind: ToolPod\nmetadata:\n  name: weather\n  namespace: acme\n  version: 1.2.0\nspec:\n  command: ["python", "main.py"]\n  tools:\n    - name: get\n',
    );
    const io = capture();
    new BuildCommand(io).run(['--manifest', file, '--push']);
    expect(io.stdout).toContain('Generated Dockerfile:\n---\n# Auto-generated Dockerfile for weather\n');
    expect(io.stdout).toContain('\nImage tag: acme/weather:1.2.0\n');
    expect(io.stdout).toContain('  docker push acme/weather:1.2.0\n');
  });

  it('build reports a missing manifest', () => {
    expect(() => new BuildCommand(capture()).run(['--manifest', path.join(tmp, 'missing.yaml')])).toThrow(/^failed to read manifest: /);
  });

  it('auth subcommands', () => {
    for (const args of [[], ['login'], ['logout'], ['status'], ['-h'], ['--help'], ['help']]) {
      expect(() => new AuthCommand(capture()).run(args)).not.toThrow();
    }
    expect(() => new AuthCommand(capture()).run(['unknown'])).toThrow('unknown auth subcommand: unknown');
  });

  it('version subcommands', () => {
    const io = capture();
    new VersionCommand(io).run([]);
    expect(io.stdout).toBe('mcp-meta 0.1.0\n');
    for (const bump of ['patch', 'minor', 'major']) expect(() => new VersionCommand(capture()).run(['bump', bump])).not.toThrow();
    expect(() => new VersionCommand(capture()).run(['bump'])).toThrow('bump type required: patch, minor, or major');
    expect(() => new VersionCommand(capture()).run(['bump', 'invalid'])).toThrow('invalid bump type: invalid (must be patch, minor, or major)');
    expect(() => new VersionCommand(capture()).run(['set', '2.0.0'])).not.toThrow();
    expect(() => new VersionCommand(capture()).run(['set'])).toThrow('version required');
    for (const arg of ['-h', '--help', 'help']) expect(() => new VersionCommand(capture()).run([arg])).not.toThrow();
    expect(() => new VersionCommand(capture()).run(['unknown'])).toThrow('unknown version subcommand: unknown');
  });
});

describe('InitCommand (Go: cli/init_test.go)', () => {
  const run = (args: string[]) => new InitCommand(capture()).run(args);
  const read = (...p: string[]) => readFileSync(path.join(...p), 'utf8');

  it('prints help', () => {
    for (const arg of ['-h', '--help']) expect(() => run([arg])).not.toThrow();
  });

  it('requires a name', () => {
    expect(() => run([])).toThrow('project name is required');
  });

  it('creates a Python project', () => {
    const dir = path.join(tmp, 'my-python-tool');
    run(['my-python-tool', '--language', 'python', '--dir', dir]);
    for (const f of ['mcp-meta.yaml', 'main.py', 'pyproject.toml']) expect(existsSync(path.join(dir, f))).toBe(true);
    const manifest = read(dir, 'mcp-meta.yaml');
    for (const check of ['apiVersion: mcp-meta/v1', 'kind: ToolPod', 'name: my-python-tool', 'python']) expect(manifest).toContain(check);
    const mainPy = read(dir, 'main.py');
    for (const check of ['json', 'sys.stdin', 'sys.stdout', 'jsonrpc', 'method']) expect(mainPy).toContain(check);
  });

  it('creates a Go project', () => {
    const dir = path.join(tmp, 'my-go-tool');
    run(['my-go-tool', '--language', 'go', '--dir', dir]);
    for (const f of ['mcp-meta.yaml', 'main.go', 'go.mod']) expect(existsSync(path.join(dir, f))).toBe(true);
    expect(read(dir, 'mcp-meta.yaml')).toContain('go');
    const mainGo = read(dir, 'main.go');
    for (const check of ['package main', 'func main()', 'json', 'bufio.NewScanner', 'json.Unmarshal', 'json.Marshal']) expect(mainGo).toContain(check);
    expect(read(dir, 'go.mod')).toContain('module');
  });

  it('creates a Node project', () => {
    const dir = path.join(tmp, 'my-node-tool');
    run(['my-node-tool', '--language', 'node', '--dir', dir]);
    for (const f of ['mcp-meta.yaml', 'index.js', 'package.json']) expect(existsSync(path.join(dir, f))).toBe(true);
    const pkg = read(dir, 'package.json');
    for (const check of ['my-node-tool', '"main"', 'index.js']) expect(pkg).toContain(check);
    const index = read(dir, 'index.js');
    for (const check of ['readline', 'JSON.parse', 'JSON.stringify']) expect(index).toContain(check);
  });

  it('defaults to python', () => {
    const dir = path.join(tmp, 'default-tool');
    run(['default-tool', '--dir', dir]);
    expect(existsSync(path.join(dir, 'main.py'))).toBe(true);
  });

  it('rejects an invalid language', () => {
    expect(() => run(['invalid-tool', '--language', 'rust', '--dir', path.join(tmp, 'invalid-tool')])).toThrow('invalid language');
  });

  it('refuses an existing directory', () => {
    const dir = path.join(tmp, 'existing');
    mkdirSync(dir);
    expect(() => run(['existing', '--dir', dir])).toThrow(`directory already exists: ${dir}`);
  });

  it('writes marketplace and tool fields into the manifest', () => {
    const dir = path.join(tmp, 'marketplace-tool');
    run(['marketplace-tool', '--dir', dir]);
    const manifest = read(dir, 'mcp-meta.yaml');
    for (const check of ['namespace:', 'version:', 'description:', 'marketplace:', 'pricing:', 'model:', 'tools:', '- name:', 'inputSchema:']) {
      expect(manifest).toContain(check);
    }
  });

  it.each<[string, boolean]>([
    ['valid-name', false],
    ['my-tool', false],
    ['tool123', false],
    ['UPPERCASE', true],
    ['with spaces', true],
    ['with_underscore', true],
    ['with.dot', true],
    ['with/slash', true],
    ['', true],
  ])('validates the name %j', (name, wantErr) => {
    const dir = path.join(tmp, 'project');
    if (wantErr) expect(() => run([name, '--dir', dir])).toThrow();
    else expect(() => run([name, '--dir', dir])).not.toThrow();
  });

  it('honours --namespace', () => {
    const dir = path.join(tmp, 'ns-tool');
    run(['ns-tool', '--namespace', 'myorg', '--dir', dir]);
    expect(read(dir, 'mcp-meta.yaml')).toContain('namespace: myorg');
  });
});
