import { createInterface } from 'node:readline';
import { Command } from 'nest-commander';
import { AppContext } from '@/cli/app-context';
import { findProjectContainers } from '@/cli/commands/container.commands';
import { Executor } from '@/cli/executor';
import { DrunCommand } from '@/cli/framework/drun-command';
import type { CommandSpec } from '@/cli/framework/types';
import { errorMessage } from '@/common/errors';
import { ExecHandler } from '@/container/exec';

function out(text: string): void {
  process.stdout.write(text);
}

const HELP_TEXT = `Available commands:
  help, h, ?    - Show this help
  env           - Show environment variables
  top           - Show running processes
  diff          - Show filesystem changes
  shell         - Open interactive shell
  exec <cmd>    - Execute command in container
  exit, quit, q - Exit debug mode
`;

/** `drun debug`: an interactive REPL against the project container. */
@Command({ name: 'debug' })
export class DebugCommand extends DrunCommand {
  protected readonly spec: CommandSpec = {
    use: 'debug',
    short: 'Enter debug mode',
    long: `Enter debug mode to interactively troubleshoot the container.
Debug mode provides commands to inspect the environment, view diffs,
retry failed commands, and more.`,
    example: `  drun debug
  drun debug --last-error`,
  };

  constructor(app: AppContext) {
    super(app);
  }

  protected async execute(): Promise<void> {
    const app = this.app;
    const cfg = app.config;
    if (!cfg) {
      throw new Error('no .drun.yaml config found');
    }
    const client = await app.newClient();
    const lines = createInterface({ input: process.stdin, terminal: false });
    try {
      const executor = new Executor(client, cfg, app.options.quiet);
      const containerName = executor.containerName();
      const containers = await findProjectContainers(client, containerName);
      const container = containers[0];
      if (!container) {
        throw new Error("no container found for this project (run 'drun run' first)");
      }
      const containerId = container.Id;

      out(`Debug mode - Container: ${containerName}\n`);
      out('Commands: help, env, top, diff, shell, exec <cmd>, exit\n');
      out('\n');

      const exec = new ExecHandler(client.client);
      const execOptions = { workingDir: cfg.workdir, stdout: process.stdout, stderr: process.stderr };
      const iterator = lines[Symbol.asyncIterator]();

      for (;;) {
        out('debug> ');
        const next = await iterator.next();
        if (next.done) {
          break;
        }

        const parts = next.value
          .trim()
          .split(/\s+/)
          .filter((part) => part !== '');
        if (parts.length === 0) {
          continue;
        }
        const cmd = parts[0] as string;
        const args = parts.slice(1);

        switch (cmd) {
          case 'help':
          case 'h':
          case '?':
            out(HELP_TEXT);
            break;

          case 'env':
            await exec.exec(containerId, ['env'], execOptions).catch(() => undefined);
            break;

          case 'top': {
            let top;
            try {
              top = await client.containerTop(containerId);
            } catch (err) {
              out(`Error: ${errorMessage(err)}\n`);
              continue;
            }
            out(`${top.Titles.join('\t')}\n`);
            for (const proc of top.Processes) {
              out(`${proc.join('\t')}\n`);
            }
            break;
          }

          case 'diff': {
            let changes;
            try {
              changes = await client.containerDiff(containerId);
            } catch (err) {
              out(`Error: ${errorMessage(err)}\n`);
              continue;
            }
            if (changes.length === 0) {
              out('No filesystem changes\n');
              continue;
            }
            for (const change of changes) {
              const kind = change.Kind === 0 ? 'M' : change.Kind === 1 ? 'A' : change.Kind === 2 ? 'D' : '?';
              out(`${kind} ${change.Path}\n`);
            }
            break;
          }

          case 'shell':
            out("Starting shell (type 'exit' to return to debug mode)...\n");
            await executor.run(containerId, ['/bin/sh'], true).catch(() => 1);
            break;

          case 'exec':
            if (args.length === 0) {
              out('Usage: exec <command>\n');
              continue;
            }
            await exec.exec(containerId, ['/bin/sh', '-c', args.join(' ')], execOptions).catch(() => undefined);
            break;

          case 'exit':
          case 'quit':
          case 'q':
            out('Exiting debug mode\n');
            return;

          default:
            out(`Unknown command: ${cmd} (type 'help' for commands)\n`);
        }
        out('\n');
      }
    } finally {
      lines.close();
      await client.close();
    }
  }
}
