import { ContextCanceledError, DeadlineExceededError, signalError } from '@/common/errors';

/**
 * Go `context.Context` helpers built on `AbortSignal`.
 * A Go function `f(ctx, ...)` becomes `f(..., signal?: AbortSignal)`.
 */

/** `context.WithTimeout`: a signal that aborts after `ms` or when the parent aborts. */
export function withTimeout(ms: number, parent?: AbortSignal): { signal: AbortSignal; cancel: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DeadlineExceededError()), ms);
  const onParentAbort = (): void => controller.abort(parent ? signalError(parent) : new ContextCanceledError());
  if (parent) {
    if (parent.aborted) {
      onParentAbort();
    } else {
      parent.addEventListener('abort', onParentAbort, { once: true });
    }
  }
  return {
    signal: controller.signal,
    cancel: () => {
      clearTimeout(timer);
      parent?.removeEventListener('abort', onParentAbort);
      if (!controller.signal.aborted) {
        controller.abort(new ContextCanceledError());
      }
    },
  };
}

/** `context.WithCancel`. */
export function withCancel(parent?: AbortSignal): { signal: AbortSignal; cancel: () => void } {
  const controller = new AbortController();
  const onParentAbort = (): void => controller.abort(parent ? signalError(parent) : new ContextCanceledError());
  if (parent) {
    if (parent.aborted) {
      onParentAbort();
    } else {
      parent.addEventListener('abort', onParentAbort, { once: true });
    }
  }
  return {
    signal: controller.signal,
    cancel: () => {
      parent?.removeEventListener('abort', onParentAbort);
      if (!controller.signal.aborted) {
        controller.abort(new ContextCanceledError());
      }
    },
  };
}

/** `time.Sleep` that wakes up early (rejecting with the context error) when the signal aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signalError(signal));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signalError(signal as AbortSignal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Installs SIGINT/SIGTERM handlers that cancel the returned signal, like the Go commands'
 * `signal.Notify(sigCh, SIGINT, SIGTERM)` + `cancel()` goroutine. Call `stop()` when done
 * (`signal.Stop`).
 */
export function cancelOnSignals(parent?: AbortSignal): { signal: AbortSignal; stop: () => void } {
  const { signal, cancel } = withCancel(parent);
  const handler = (): void => cancel();
  process.on('SIGINT', handler);
  process.on('SIGTERM', handler);
  return {
    signal,
    stop: () => {
      process.off('SIGINT', handler);
      process.off('SIGTERM', handler);
    },
  };
}
