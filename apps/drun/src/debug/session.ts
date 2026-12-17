import type { DockerClient } from '@/runtime/docker-client';

export const CommandType = {
  Env: 'env',
  Diff: 'diff',
  Retry: 'retry',
  Exit: 'exit',
  Help: 'help',
  Save: 'save',
  Status: 'status',
  Processes: 'ps',
  Shell: 'shell',
} as const;
export type CommandType = (typeof CommandType)[keyof typeof CommandType];

/** Command history and last error of a debug session. */
export class SessionState {
  commandHistory: string[] = [];
  lastCommandStr = '';
  lastError = '';
  lastExitCode = 0;

  addCommand(cmd: string): void {
    this.commandHistory.push(cmd);
  }

  lastCommand(): string {
    if (this.commandHistory.length === 0) {
      return '';
    }
    return this.commandHistory[this.commandHistory.length - 1] as string;
  }

  setLastError(err: string, exitCode: number): void {
    this.lastError = err;
    this.lastExitCode = exitCode;
  }

  clearError(): void {
    this.lastError = '';
    this.lastExitCode = 0;
  }

  /** The last `n` commands (all of them when `n` is at least the history length). */
  getHistory(n: number): string[] {
    if (n >= this.commandHistory.length) {
      return this.commandHistory;
    }
    return this.commandHistory.slice(this.commandHistory.length - n);
  }
}

/** The container a debug session is attached to. */
export class DebugContext {
  containerId = '';
  containerName = '';
  workingDir = '';
  project = '';
}

/** A parsed debug input line. */
export interface Command {
  type: CommandType;
  args: string;
  raw: string;
}

/** `strings.SplitN(s, " ", 2)`. */
function splitFirst(input: string): [string, string | undefined] {
  const index = input.indexOf(' ');
  if (index === -1) {
    return [input, undefined];
  }
  return [input.slice(0, index), input.slice(index + 1)];
}

export function parseCommand(rawInput: string): Command {
  const input = rawInput.trim();
  const [name, rest] = splitFirst(input);
  const cmdName = name.toLowerCase();

  const cmd: Command = { type: CommandType.Shell, raw: input, args: rest ?? '' };

  switch (cmdName) {
    case 'env':
      cmd.type = CommandType.Env;
      break;
    case 'diff':
      cmd.type = CommandType.Diff;
      break;
    case 'retry':
      cmd.type = CommandType.Retry;
      break;
    case 'exit':
    case 'quit':
    case 'q':
      cmd.type = CommandType.Exit;
      break;
    case 'help':
    case '?':
      cmd.type = CommandType.Help;
      break;
    case 'save':
      cmd.type = CommandType.Save;
      break;
    case 'status':
      cmd.type = CommandType.Status;
      break;
    case 'ps':
    case 'processes':
      cmd.type = CommandType.Processes;
      break;
    default:
      cmd.type = CommandType.Shell;
      cmd.args = input;
  }
  return cmd;
}

const DEBUG_COMMANDS = new Set([
  'env',
  'diff',
  'retry',
  'exit',
  'quit',
  'q',
  'help',
  '?',
  'save',
  'status',
  'ps',
  'processes',
]);

export function isDebugCommand(input: string): boolean {
  const [cmdName] = splitFirst(input.trim().toLowerCase());
  return DEBUG_COMMANDS.has(cmdName);
}

/** Context handed to a debug session when it starts after a failed command. */
export class DebugOptions {
  lastCommand = '';
  lastError = '';
  lastExitCode = 0;

  withLastCommand(cmd: string): this {
    this.lastCommand = cmd;
    return this;
  }

  withLastError(err: string, exitCode: number): this {
    this.lastError = err;
    this.lastExitCode = exitCode;
    return this;
  }
}

export class DebugPrompt {
  private hasError = false;

  withError(hasError: boolean): this {
    this.hasError = hasError;
    return this;
  }

  toString(): string {
    return this.hasError ? 'debug!> ' : 'debug> ';
  }
}

export class CommandResult {
  output = '';
  exitCode = 0;
  error = '';

  constructor(init: Partial<Pick<CommandResult, 'output' | 'exitCode' | 'error'>> = {}) {
    Object.assign(this, init);
  }

  success(): boolean {
    return this.exitCode === 0;
  }
}

export function getHelpText(): string {
  return `Debug Session Commands:
  env       Show environment variables
  diff      Show drift from baseline
  retry     Retry last failed command
  save      Save current state to config
  status    Show container status
  ps        Show running processes
  help      Show this help
  exit      Exit debug mode

Any other input is executed as a shell command.
`;
}

/** An interactive debug session. Like the Go code, the commands return placeholder output. */
export class Session {
  readonly state = new SessionState();
  readonly context = new DebugContext();

  constructor(readonly client: DockerClient | null = null) {}

  start(containerId: string, opts?: DebugOptions | null, _signal?: AbortSignal): Promise<void> {
    if (!this.client) {
      return Promise.reject(new Error('no Docker client available'));
    }
    this.context.containerId = containerId;
    if (opts) {
      this.state.addCommand(opts.lastCommand);
      if (opts.lastError !== '') {
        this.state.setLastError(opts.lastError, opts.lastExitCode);
      }
    }
    return Promise.resolve();
  }

  execute(input: string, _signal?: AbortSignal): Promise<CommandResult> {
    const cmd = parseCommand(input);
    switch (cmd.type) {
      case CommandType.Help:
        return Promise.resolve(new CommandResult({ output: getHelpText(), exitCode: 0 }));
      case CommandType.Env:
        return Promise.resolve(new CommandResult({ output: 'Environment variables...', exitCode: 0 }));
      case CommandType.Diff:
        return Promise.resolve(new CommandResult({ output: 'No drift detected', exitCode: 0 }));
      case CommandType.Retry:
        return Promise.resolve(this.executeRetry());
      case CommandType.Status:
        return Promise.resolve(new CommandResult({ output: 'Container status: running', exitCode: 0 }));
      case CommandType.Processes:
        return Promise.resolve(new CommandResult({ output: 'Process list...', exitCode: 0 }));
      case CommandType.Save:
        return Promise.resolve(new CommandResult({ output: 'State saved', exitCode: 0 }));
      case CommandType.Exit:
        return Promise.resolve(new CommandResult({ output: 'Exiting debug mode', exitCode: 0 }));
      case CommandType.Shell:
        return Promise.resolve(this.executeShell(cmd.args));
    }
  }

  private executeRetry(): CommandResult {
    const lastCmd = this.state.lastCommand();
    if (lastCmd === '') {
      return new CommandResult({ error: 'no previous command to retry', exitCode: 1 });
    }
    return this.executeShell(lastCmd);
  }

  private executeShell(cmd: string): CommandResult {
    this.state.addCommand(cmd);
    return new CommandResult({ output: `Executed: ${cmd}`, exitCode: 0 });
  }
}
