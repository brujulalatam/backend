import {
  AuthCommand,
  BuildCommand,
  DevCommand,
  processOutput,
  PublishCommand,
  VersionCommand,
  type CliOutput,
  type Command,
} from '@/cli/commands';
import { InitCommand } from '@/cli/init';

export type { CliOutput, Command } from '@/cli/commands';

const HELP_ORDER = ['init', 'build', 'dev', 'publish', 'auth', 'version'];

/** The mcp-meta command-line interface (Go: cli.CLI). */
export class Cli {
  private readonly commands = new Map<string, Command>();

  constructor(private readonly io: CliOutput = processOutput) {}

  register(cmd: Command): void {
    this.commands.set(cmd.name(), cmd);
  }

  /**
   * Runs a subcommand. Resolves true when one was handled, false when the default (server) behaviour should run:
   * no arguments, a leading flag, or an unknown first word (it may be a path). A failing subcommand rejects.
   */
  async run(args: string[]): Promise<boolean> {
    if (args.length === 0) return false;
    const cmdName = args[0];
    if (cmdName.startsWith('-')) return false;
    const cmd = this.commands.get(cmdName);
    if (!cmd) return false;
    await cmd.run(args.slice(1));
    return true;
  }

  printHelp(): void {
    let text = 'mcp-meta - Daemonless MCP tool orchestrator and marketplace CLI\n\n';
    text += 'USAGE:\n';
    text += '    mcp-meta <command> [options]\n';
    text += '    mcp-meta [server options]     # Run as MCP server (default)\n\n';
    text += 'COMMANDS:\n';
    for (const name of HELP_ORDER) {
      const cmd = this.commands.get(name);
      if (cmd) text += `    ${name.padEnd(12)} ${cmd.description()}\n`;
    }
    text += '\nSERVER OPTIONS:\n';
    text += '    -m, --manifests <DIR>      Directory containing tool manifests\n';
    text += '    -t, --transport <TYPE>     Transport type: stdio, sse\n';
    text += '    -p, --port <PORT>          Port for SSE transport\n';
    text += '    --validate                 Validate manifests and exit\n\n';
    text += "Run 'mcp-meta <command> --help' for more information on a command.\n";
    this.io.out(text);
  }

  isSubcommand(arg: string): boolean {
    return this.commands.has(arg);
  }
}

/** A CLI with init, build, dev, publish, auth and version registered (Go: cli.New()). */
export function createCli(io: CliOutput = processOutput): Cli {
  const cli = new Cli(io);
  cli.register(new InitCommand(io));
  cli.register(new BuildCommand(io));
  cli.register(new DevCommand(io));
  cli.register(new PublishCommand(io));
  cli.register(new AuthCommand(io));
  cli.register(new VersionCommand(io));
  return cli;
}
