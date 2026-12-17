/** A small equivalent of Go's context.Context: cancellation, deadline and request-scoped values. */
export class ContextError extends Error {
  constructor(
    message: string,
    readonly isDeadline: boolean,
  ) {
    super(message);
    this.name = 'ContextError';
  }
}

export const Canceled = new ContextError('context canceled', false);
export const DeadlineExceeded = new ContextError('context deadline exceeded', true);

export type CancelFunc = () => void;

export class Context {
  private constructor(
    readonly signal: AbortSignal,
    /** Absolute deadline in epoch milliseconds, if any. */
    readonly deadline: number | undefined,
    private readonly values: ReadonlyMap<unknown, unknown>,
  ) {}

  private static readonly bg = new Context(new AbortController().signal, undefined, new Map());

  static background(): Context {
    return Context.bg;
  }

  /** Returns Canceled or DeadlineExceeded once the context is done, otherwise undefined. */
  err(): ContextError | undefined {
    if (!this.signal.aborted) return undefined;
    const reason: unknown = this.signal.reason;
    return reason instanceof ContextError ? reason : Canceled;
  }

  done(): boolean {
    return this.signal.aborted;
  }

  value<T>(key: unknown): T | undefined {
    return this.values.get(key) as T | undefined;
  }

  withValue(key: unknown, value: unknown): Context {
    const values = new Map(this.values);
    values.set(key, value);
    return new Context(this.signal, this.deadline, values);
  }

  withCancel(): [Context, CancelFunc] {
    return this.derive(undefined);
  }

  withTimeout(ms: number): [Context, CancelFunc] {
    return this.derive(Date.now() + ms);
  }

  withDeadline(at: number): [Context, CancelFunc] {
    return this.derive(at);
  }

  private derive(deadline: number | undefined): [Context, CancelFunc] {
    const controller = new AbortController();
    const effective = deadline === undefined ? this.deadline : this.deadline === undefined ? deadline : Math.min(deadline, this.deadline);
    const ctx = new Context(controller.signal, effective, this.values);
    let timer: NodeJS.Timeout | undefined;
    const onParentAbort = () => abort(this.err() ?? Canceled);
    const abort = (reason: ContextError) => {
      if (controller.signal.aborted) return;
      if (timer) clearTimeout(timer);
      this.signal.removeEventListener('abort', onParentAbort);
      controller.abort(reason);
    };
    if (this.signal.aborted) {
      controller.abort(this.err() ?? Canceled);
    } else {
      this.signal.addEventListener('abort', onParentAbort, { once: true });
      if (deadline !== undefined) {
        const delay = deadline - Date.now();
        if (delay <= 0) {
          abort(DeadlineExceeded);
        } else {
          timer = setTimeout(() => abort(DeadlineExceeded), delay);
          timer.unref?.();
        }
      }
    }
    return [ctx, () => abort(Canceled)];
  }

  /** Resolves when the context is done. */
  whenDone(): Promise<ContextError> {
    if (this.signal.aborted) return Promise.resolve(this.err() ?? Canceled);
    return new Promise((resolve) => {
      this.signal.addEventListener('abort', () => resolve(this.err() ?? Canceled), { once: true });
    });
  }
}

/** Sleeps for ms, or until the context is done (returns false then). */
export function sleep(ms: number, ctx?: Context): Promise<boolean> {
  return new Promise((resolve) => {
    if (ctx?.done()) {
      resolve(false);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      ctx?.signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    ctx?.signal.addEventListener('abort', onAbort, { once: true });
  });
}
