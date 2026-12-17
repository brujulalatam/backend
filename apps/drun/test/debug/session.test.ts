import { describe, expect, it } from 'vitest';
import {
  CommandResult,
  CommandType,
  DebugContext,
  DebugOptions,
  DebugPrompt,
  getHelpText,
  isDebugCommand,
  parseCommand,
  Session,
  SessionState,
} from '@/debug/session';
import type { DockerClient } from '@/runtime/docker-client';

describe('debug session', () => {
  it('DebugSessionNew', () => {
    expect(new Session(null)).toBeDefined();
  });

  it('DebugSessionStateNew', () => {
    const state = new SessionState();
    expect(state.commandHistory).toEqual([]);
  });

  it('DebugSessionStateAddCommand', () => {
    const state = new SessionState();
    state.addCommand('ls -la');
    state.addCommand('pwd');
    expect(state.commandHistory).toHaveLength(2);
    expect(state.lastCommand()).toBe('pwd');
  });

  it('DebugSessionStateLastCommandEmpty', () => {
    expect(new SessionState().lastCommand()).toBe('');
  });

  it('DebugSessionStateSetLastError', () => {
    const state = new SessionState();
    state.setLastError('command failed', 1);
    expect(state.lastError).toBe('command failed');
    expect(state.lastExitCode).toBe(1);
  });

  it('DebugSessionStateClearError', () => {
    const state = new SessionState();
    state.setLastError('error', 1);
    state.clearError();
    expect(state.lastError).toBe('');
    expect(state.lastExitCode).toBe(0);
  });

  it.each([
    ['env', CommandType.Env],
    ['diff', CommandType.Diff],
    ['retry', CommandType.Retry],
    ['exit', CommandType.Exit],
    ['help', CommandType.Help],
    ['save', CommandType.Save],
    ['status', CommandType.Status],
    ['ps', CommandType.Processes],
  ])('DebugCommandParse %s', (input, expected) => {
    expect(parseCommand(input).type).toBe(expected);
  });

  it('DebugCommandParseShell', () => {
    const cmd = parseCommand('ls -la /tmp');
    expect(cmd.type).toBe(CommandType.Shell);
    expect(cmd.args).toBe('ls -la /tmp');
  });

  it('DebugOptionsNew', () => {
    expect(new DebugOptions()).toBeDefined();
  });

  it('DebugOptionsWithContext', () => {
    expect(new DebugOptions().withLastCommand('go test ./...').lastCommand).toBe('go test ./...');
  });

  it('DebugOptionsWithLastError', () => {
    const opts = new DebugOptions().withLastError('test failed', 1);
    expect(opts.lastError).toBe('test failed');
    expect(opts.lastExitCode).toBe(1);
  });

  it('DebugPromptDefault', () => {
    expect(new DebugPrompt().toString()).toBe('debug> ');
  });

  it('DebugPromptWithError', () => {
    expect(new DebugPrompt().withError(true).toString()).toContain('!');
  });

  it('DebugHelpText', () => {
    const help = getHelpText();
    for (const word of ['env', 'diff', 'retry', 'exit']) {
      expect(help).toContain(word);
    }
  });

  it('DebugSessionIsDebugCommand', () => {
    expect(isDebugCommand('env')).toBe(true);
    expect(isDebugCommand('diff')).toBe(true);
    expect(isDebugCommand('retry')).toBe(true);
    expect(isDebugCommand('exit')).toBe(true);
    expect(isDebugCommand('help')).toBe(true);
    expect(isDebugCommand('ls')).toBe(false);
    expect(isDebugCommand('cat /etc/hosts')).toBe(false);
  });

  it('CommandResultNew', () => {
    const result = new CommandResult({ output: 'command output', exitCode: 0 });
    expect(result.output).toBe('command output');
    expect(result.success()).toBe(true);
  });

  it('CommandResultFailure', () => {
    const result = new CommandResult({ output: 'error', exitCode: 1, error: 'command failed' });
    expect(result.success()).toBe(false);
    expect(result.error).toBe('command failed');
  });

  it('DebugSessionStateHistory', () => {
    const state = new SessionState();
    state.addCommand('cmd1');
    state.addCommand('cmd2');
    state.addCommand('cmd3');
    expect(state.getHistory(2)).toEqual(['cmd2', 'cmd3']);
  });

  it('DebugSessionStateHistoryAll', () => {
    const state = new SessionState();
    state.addCommand('cmd1');
    state.addCommand('cmd2');
    expect(state.getHistory(10)).toHaveLength(2);
  });

  it('DebugContextNew', () => {
    expect(new DebugContext()).toBeDefined();
  });

  it('DebugContextSetContainer', () => {
    const ctx = new DebugContext();
    ctx.containerId = 'abc123';
    ctx.containerName = 'mycontainer';
    expect(ctx.containerId).toBe('abc123');
    expect(ctx.containerName).toBe('mycontainer');
  });

  it('DebugContextSetWorkingDir', () => {
    const ctx = new DebugContext();
    ctx.workingDir = '/workspace';
    expect(ctx.workingDir).toBe('/workspace');
  });

  it('Start requires a Docker client and records the failed command', async () => {
    await expect(new Session(null).start('abc')).rejects.toThrow('no Docker client available');

    const session = new Session({} as DockerClient);
    await session.start('abc', new DebugOptions().withLastCommand('make').withLastError('boom', 2));
    expect(session.context.containerId).toBe('abc');
    expect(session.state.lastCommand()).toBe('make');
    expect(session.state.lastExitCode).toBe(2);
  });

  it('Execute dispatches commands', async () => {
    const session = new Session(null);
    expect((await session.execute('retry')).error).toBe('no previous command to retry');
    expect((await session.execute('ls -la')).output).toBe('Executed: ls -la');
    expect((await session.execute('retry')).output).toBe('Executed: ls -la');
    expect((await session.execute('q')).output).toBe('Exiting debug mode');
    expect((await session.execute('?')).output).toBe(getHelpText());
  });
});
