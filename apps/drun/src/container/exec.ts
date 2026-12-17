import type { Duplex } from 'node:stream';
import { sleep } from '@/common/context';
import { wrapError } from '@/common/errors';
import { BufferWriter, MultiWriter, type Writer } from '@/common/writer';
import { bindStreamToSignal, copyStream, demuxStream, type DockerClient } from '@/runtime/docker-client';

/** The Docker operations command execution needs. */
export type ExecClient = Pick<DockerClient, 'execCreate' | 'execAttach' | 'execInspect'>;

/** Command execution options (Go `container.ExecOptions`). */
export interface ExecOptions {
  tty?: boolean;
  detach?: boolean;
  privileged?: boolean;
  user?: string;
  workingDir?: string;
  env?: string[];
  stdin?: NodeJS.ReadableStream;
  stdout?: Writer;
  stderr?: Writer;
}

/** Result of a finished command. */
export interface ExecResult {
  exitCode: number;
  stdout: Buffer;
  stderr: Buffer;
}

const EXEC_EXIT_POLL_MS = 10;
const EXEC_EXIT_POLL_LIMIT = 200;

/** Runs commands inside a container through the exec API. */
export class ExecHandler {
  constructor(private readonly client: ExecClient | null | undefined) {}

  private requireClient(): ExecClient {
    if (!this.client) {
      throw new Error('no Docker client available');
    }
    return this.client;
  }

  /**
   * Runs `cmd` and collects its output (also copied to `opts.stdout`/`opts.stderr`). Non-TTY
   * output is demultiplexed into stdout and stderr.
   */
  async exec(containerId: string, cmd: string[], opts: ExecOptions = {}, signal?: AbortSignal): Promise<ExecResult> {
    const client = this.requireClient();

    let execId: string;
    try {
      ({ id: execId } = await client.execCreate(
        containerId,
        {
          Cmd: cmd,
          Tty: opts.tty ?? false,
          Privileged: opts.privileged ?? false,
          User: opts.user ?? '',
          WorkingDir: opts.workingDir ?? '',
          Env: opts.env,
          AttachStdin: opts.stdin !== undefined,
          AttachStdout: true,
          AttachStderr: true,
        },
        signal,
      ));
    } catch (err) {
      throw wrapError('failed to create exec', err);
    }

    let stream: Duplex;
    try {
      stream = await client.execAttach(execId, { tty: opts.tty ?? false, stdin: opts.stdin !== undefined }, signal);
    } catch (err) {
      throw wrapError('failed to attach to exec', err);
    }

    const stdout = new BufferWriter();
    const stderr = new BufferWriter();
    const outWriter: Writer = opts.stdout ? new MultiWriter(stdout, opts.stdout) : stdout;
    const errWriter: Writer = opts.stderr ? new MultiWriter(stderr, opts.stderr) : stderr;

    const unbind = bindStreamToSignal(stream, signal);
    try {
      if (opts.stdin) {
        opts.stdin.pipe(stream);
      }
      if (opts.tty) {
        await copyStream(stream, outWriter);
      } else {
        await demuxStream(stream, outWriter, errWriter);
      }
    } catch (err) {
      throw wrapError('failed to read exec output', err);
    } finally {
      unbind();
      opts.stdin?.unpipe(stream);
      stream.destroy();
    }

    let inspect;
    try {
      inspect = await client.execInspect(execId, signal);
      // The exit code is recorded right after the output stream closes; wait for it briefly.
      for (let attempt = 0; inspect.Running && attempt < EXEC_EXIT_POLL_LIMIT; attempt++) {
        await sleep(EXEC_EXIT_POLL_MS, signal);
        inspect = await client.execInspect(execId, signal);
      }
    } catch (err) {
      throw wrapError('failed to inspect exec', err);
    }

    return { exitCode: inspect.ExitCode, stdout: stdout.toBuffer(), stderr: stderr.toBuffer() };
  }

  /** Runs `cmd` with a TTY, piping `opts.stdin` in and the output to `opts.stdout`. */
  async execInteractive(
    containerId: string,
    cmd: string[],
    opts: ExecOptions = {},
    signal?: AbortSignal,
  ): Promise<void> {
    const client = this.requireClient();

    let execId: string;
    try {
      ({ id: execId } = await client.execCreate(
        containerId,
        {
          Cmd: cmd,
          Tty: true,
          Privileged: opts.privileged ?? false,
          User: opts.user ?? '',
          WorkingDir: opts.workingDir ?? '',
          Env: opts.env,
          AttachStdin: true,
          AttachStdout: true,
          AttachStderr: true,
        },
        signal,
      ));
    } catch (err) {
      throw wrapError('failed to create exec', err);
    }

    let stream: Duplex;
    try {
      stream = await client.execAttach(execId, { tty: true, stdin: true }, signal);
    } catch (err) {
      throw wrapError('failed to attach to exec', err);
    }

    const unbind = bindStreamToSignal(stream, signal);
    try {
      if (opts.stdin) {
        opts.stdin.pipe(stream);
      }
      if (opts.stdout) {
        try {
          await copyStream(stream, opts.stdout);
        } catch (err) {
          throw wrapError('failed to read exec output', err);
        }
      }
    } finally {
      unbind();
      opts.stdin?.unpipe(stream);
      stream.destroy();
    }
  }
}

/**
 * Go's `stdCopy` helper: copies the attach stream to `stdout` as-is (frame headers included).
 * Kept for API parity; `ExecHandler.exec` demultiplexes with `demuxStream` instead.
 */
export function stdCopy(stdout: Writer, _stderr: Writer, src: NodeJS.ReadableStream): Promise<number> {
  return copyStream(src, stdout);
}
