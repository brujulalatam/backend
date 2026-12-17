/**
 * Error helpers that mirror Go's error handling idioms:
 * - `wrapError` is `fmt.Errorf("prefix: %w", err)`
 * - `isError` is `errors.Is` / `errors.As` over the `cause` chain
 * - `ContextCanceledError` / `DeadlineExceededError` are `context.Canceled` / `context.DeadlineExceeded`
 */

/** Returns the message of any thrown value, like Go's `err.Error()`. */
export function errorMessage(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}

/** `fmt.Errorf("<message>: %w", cause)`: keeps the cause for `isError`. */
export function wrapError(message: string, cause: unknown): Error {
  return new Error(`${message}: ${errorMessage(cause)}`, { cause });
}

type ErrorClass = abstract new (...args: never[]) => Error;

/**
 * `errors.Is` / `errors.As`: true when `err` or any error in its `cause` chain is the given
 * instance or an instance of the given class.
 */
export function isError(err: unknown, target: Error | ErrorClass): boolean {
  let current: unknown = err;
  const seen = new Set<unknown>();
  while (current instanceof Error && !seen.has(current)) {
    seen.add(current);
    if (typeof target === 'function' ? current instanceof target : current === target) {
      return true;
    }
    current = current.cause;
  }
  return false;
}

/** `context.Canceled`. */
export class ContextCanceledError extends Error {
  constructor() {
    super('context canceled');
    this.name = 'ContextCanceledError';
  }
}

/** `context.DeadlineExceeded`. */
export class DeadlineExceededError extends Error {
  constructor() {
    super('context deadline exceeded');
    this.name = 'DeadlineExceededError';
  }
}

/** Converts an aborted signal into the matching context error. */
export function signalError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof DeadlineExceededError || reason instanceof ContextCanceledError) {
    return reason;
  }
  if (reason instanceof Error && reason.name === 'TimeoutError') {
    return new DeadlineExceededError();
  }
  return new ContextCanceledError();
}

/** Throws the context error when the signal is already aborted (`ctx.Err() != nil`). */
export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw signalError(signal);
  }
}

/**
 * Thrown by a command that must end the process with a specific exit code without printing an
 * error, like Go's `os.Exit(code)` after a failed container command.
 */
export class ExitCodeError extends Error {
  constructor(readonly exitCode: number) {
    super(`exit status ${exitCode}`);
    this.name = 'ExitCodeError';
  }
}
