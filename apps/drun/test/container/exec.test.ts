import { PassThrough, Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { BufferWriter } from '@/common/writer';
import { ExecHandler, stdCopy, type ExecClient, type ExecOptions, type ExecResult } from '@/container/exec';
import type { ExecConfig } from '@/runtime/docker-client';

/** One multiplexed attach frame (stream type 1 = stdout, 2 = stderr). */
function frame(streamType: number, text: string): Buffer {
  const payload = Buffer.from(text);
  const header = Buffer.alloc(8);
  header[0] = streamType;
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

function fakeExecClient(output: Buffer[], exitCode: number): { client: ExecClient; created: ExecConfig[] } {
  const created: ExecConfig[] = [];
  const client: ExecClient = {
    execCreate: (_containerId, config) => {
      created.push(config);
      return Promise.resolve({ id: 'exec-1' });
    },
    execAttach: () => {
      const stream = new PassThrough();
      setImmediate(() => {
        for (const chunk of output) {
          stream.write(chunk);
        }
        stream.end();
      });
      return Promise.resolve(stream);
    },
    execInspect: () => Promise.resolve({ ExitCode: exitCode, Running: false }),
  };
  return { client, created };
}

describe('ExecHandler', () => {
  it('TestExecHandlerNew', () => {
    expect(new ExecHandler(null)).toBeDefined();
  });

  it('TestExecOptionsStruct', () => {
    const opts: ExecOptions = {
      tty: true,
      detach: true,
      privileged: true,
      user: '1000:1000',
      workingDir: '/app',
      env: ['DEBUG=true'],
    };
    expect(opts.tty).toBe(true);
    expect(opts.detach).toBe(true);
    expect(opts.privileged).toBe(true);
    expect(opts.user).toBe('1000:1000');
    expect(opts.workingDir).toBe('/app');
    expect(opts.env).toContain('DEBUG=true');
  });

  it('TestExecOptionsZeroValue', () => {
    const opts: ExecOptions = {};
    expect(opts.tty ?? false).toBe(false);
    expect(opts.detach ?? false).toBe(false);
    expect(opts.privileged ?? false).toBe(false);
    expect(opts.user ?? '').toBe('');
    expect(opts.workingDir ?? '').toBe('');
    expect(opts.env).toBeUndefined();
  });

  it('TestExecResultSuccess', () => {
    const result: ExecResult = { exitCode: 0, stdout: Buffer.from('output'), stderr: Buffer.alloc(0) };
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe('output');
  });

  it('TestExecResultFailure', () => {
    const result: ExecResult = { exitCode: 1, stdout: Buffer.alloc(0), stderr: Buffer.from('error message') };
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString()).toBe('error message');
  });

  it('TestExecResultCombinedOutput', () => {
    const result: ExecResult = { exitCode: 0, stdout: Buffer.from('stdout\n'), stderr: Buffer.from('stderr\n') };
    const combined = result.stdout.toString() + result.stderr.toString();
    expect(combined).toContain('stdout');
    expect(combined).toContain('stderr');
  });

  it('demultiplexes non-TTY output and tees it to the given writers', async () => {
    const { client, created } = fakeExecClient([frame(1, 'out-1\n'), frame(2, 'err-1\n'), frame(1, 'out-2\n')], 3);
    const teeOut = new BufferWriter();
    const teeErr = new BufferWriter();

    const result = await new ExecHandler(client).exec('container', ['ls', '-la'], {
      workingDir: '/app',
      stdout: teeOut,
      stderr: teeErr,
    });

    expect(result.exitCode).toBe(3);
    expect(result.stdout.toString()).toBe('out-1\nout-2\n');
    expect(result.stderr.toString()).toBe('err-1\n');
    expect(teeOut.toString()).toBe('out-1\nout-2\n');
    expect(teeErr.toString()).toBe('err-1\n');
    expect(created[0]).toMatchObject({
      Cmd: ['ls', '-la'],
      Tty: false,
      WorkingDir: '/app',
      AttachStdin: false,
      AttachStdout: true,
      AttachStderr: true,
    });
  });

  it('copies TTY output raw', async () => {
    const { client } = fakeExecClient([Buffer.from('raw tty output')], 0);
    const result = await new ExecHandler(client).exec('container', ['sh'], { tty: true });
    expect(result.stdout.toString()).toBe('raw tty output');
    expect(result.stderr.length).toBe(0);
  });

  it('wraps exec creation errors', async () => {
    const client: ExecClient = {
      execCreate: () => Promise.reject(new Error('No such container: x')),
      execAttach: () => Promise.reject(new Error('unreachable')),
      execInspect: () => Promise.reject(new Error('unreachable')),
    };
    await expect(new ExecHandler(client).exec('x', ['true'])).rejects.toThrow(
      'failed to create exec: No such container: x',
    );
  });

  it('stdCopy copies the stream as-is', async () => {
    const out = new BufferWriter();
    const written = await stdCopy(out, new BufferWriter(), Readable.from([Buffer.from('abc'), Buffer.from('def')]));
    expect(written).toBe(6);
    expect(out.toString()).toBe('abcdef');
  });
});
