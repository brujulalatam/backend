import { withTimeout } from '@/common/context';
import { DeadlineExceededError, signalError, wrapError } from '@/common/errors';
import { SECOND, toMilliseconds } from '@/common/duration';
import type { DockerClient } from '@/runtime/docker-client';

/** The Docker operations signal forwarding needs. */
export type SignalClient = Pick<DockerClient, 'containerKill' | 'containerWait'>;

/** Linux signal numbers (the signals are delivered inside Linux containers). */
const SIGNAL_MAP: Readonly<Record<string, number>> = Object.freeze({
  SIGINT: 2,
  SIGTERM: 15,
  SIGHUP: 1,
  SIGKILL: 9,
  SIGQUIT: 3,
  SIGUSR1: 10,
  SIGUSR2: 12,
  SIGSTOP: 19,
  SIGCONT: 18,
});

/** `syscall.SIGINT`, `syscall.SIGTERM`, ... as Linux signal numbers. */
export const Signal = {
  SIGHUP: 1,
  SIGINT: 2,
  SIGQUIT: 3,
  SIGKILL: 9,
  SIGUSR1: 10,
  SIGUSR2: 12,
  SIGTERM: 15,
  SIGCONT: 18,
  SIGSTOP: 19,
} as const;

/** Host signals forwarded to the container by default. */
export const DefaultForwardSignals: readonly NodeJS.Signals[] = Object.freeze([
  'SIGINT',
  'SIGTERM',
  'SIGHUP',
  'SIGQUIT',
]);

export interface SignalOptions {
  /** Nanoseconds to wait after SIGINT/SIGTERM before SIGKILL. */
  gracePeriod: number;
  signals: readonly NodeJS.Signals[];
}

/** `SIGTERM`, `TERM` or `term` → 15. Throws for unknown names. */
export function signalNameToNumber(input: string): number {
  let name = input.toUpperCase();
  if (!name.startsWith('SIG')) {
    name = `SIG${name}`;
  }
  const sig = Object.prototype.hasOwnProperty.call(SIGNAL_MAP, name) ? SIGNAL_MAP[name] : undefined;
  if (sig === undefined) {
    throw new Error(`unknown signal: ${name}`);
  }
  return sig;
}

/** 15 → `SIGTERM`; unknown numbers give `signal <n>`. */
export function signalNumberToName(sig: number): string {
  for (const [name, value] of Object.entries(SIGNAL_MAP)) {
    if (value === sig) {
      return name;
    }
  }
  return `signal ${sig}`;
}

/** Resolves or rejects with the promise, or rejects with the context error when the signal aborts first. */
function raceSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => undefined);
    return Promise.reject(signalError(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signalError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

/** Forwards host signals to a container and stops containers gracefully. */
export class SignalForwarder {
  constructor(private readonly client: SignalClient | null | undefined) {}

  private requireClient(): SignalClient {
    if (!this.client) {
      throw new Error('no Docker client available');
    }
    return this.client;
  }

  /**
   * Forwards the host signals to the container until `signal` aborts. SIGINT/SIGTERM wait up to
   * the grace period for the container to exit, then SIGKILL it.
   */
  forward(containerId: string, optsInput?: SignalOptions | null, signal?: AbortSignal): Promise<void> {
    const opts: SignalOptions = optsInput ?? { gracePeriod: 10 * SECOND, signals: DefaultForwardSignals };

    return new Promise<void>((resolve, reject) => {
      let chain = Promise.resolve();
      let finished = false;
      const listeners = new Map<NodeJS.Signals, () => void>();

      const cleanup = (): void => {
        finished = true;
        for (const [name, listener] of listeners) {
          process.off(name, listener);
        }
        signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = (): void => {
        cleanup();
        resolve();
      };

      for (const name of opts.signals) {
        const listener = (): void => {
          chain = chain.then(async () => {
            if (finished) {
              return;
            }
            try {
              await this.forwardSignal(containerId, name, opts.gracePeriod, signal);
            } catch (err) {
              cleanup();
              reject(err instanceof Error ? err : new Error(String(err)));
            }
          });
        };
        try {
          process.on(name, listener);
          listeners.set(name, listener);
        } catch {
          // The platform cannot listen for this signal (e.g. SIGQUIT on Windows).
        }
      }

      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  private async forwardSignal(
    containerId: string,
    sigName: string,
    gracePeriod: number,
    signal?: AbortSignal,
  ): Promise<void> {
    let sysSignal: number;
    try {
      sysSignal = signalNameToNumber(sigName);
    } catch {
      throw new Error('invalid signal type');
    }
    const signalName = signalNumberToName(sysSignal);
    const client = this.requireClient();

    try {
      await client.containerKill(containerId, signalName, signal);
    } catch (err) {
      throw wrapError(`failed to forward signal ${signalName}`, err);
    }

    if (sysSignal === Signal.SIGTERM || sysSignal === Signal.SIGINT) {
      const wait = withTimeout(toMilliseconds(gracePeriod), signal);
      try {
        await raceSignal(client.containerWait(containerId, '', wait.signal), wait.signal);
      } catch (err) {
        if (!(err instanceof DeadlineExceededError)) {
          throw err;
        }
        try {
          await client.containerKill(containerId, 'SIGKILL', signal);
        } catch {
          // Ignored, like the Go forwarder.
        }
      } finally {
        wait.cancel();
      }
    }
  }

  sendSignal(containerId: string, sig: number, signal?: AbortSignal): Promise<void> {
    return this.requireClient().containerKill(containerId, signalNumberToName(sig), signal);
  }

  /** SIGTERM, then SIGKILL when the container has not exited after `gracePeriod` nanoseconds. */
  async stopWithGrace(containerId: string, gracePeriod: number, signal?: AbortSignal): Promise<void> {
    await this.sendSignal(containerId, Signal.SIGTERM, signal);

    const wait = withTimeout(toMilliseconds(gracePeriod), signal);
    try {
      await raceSignal(this.requireClient().containerWait(containerId, '', wait.signal), wait.signal);
    } catch (err) {
      if (err instanceof DeadlineExceededError) {
        await this.sendSignal(containerId, Signal.SIGKILL, signal);
        return;
      }
      throw err;
    } finally {
      wait.cancel();
    }
  }
}
