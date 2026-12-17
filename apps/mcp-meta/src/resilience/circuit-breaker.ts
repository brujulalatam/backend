import { Canceled, type Context } from '@/common/context';
import type { Logger } from '@/common/logger';

/** ErrCircuitOpen. */
export class CircuitOpenError extends Error {
  constructor(pod: string) {
    super(`circuit breaker is open: pod ${pod}`);
    this.name = 'CircuitOpenError';
  }
}

export enum CircuitState {
  Closed = 0,
  Open = 1,
  HalfOpen = 2,
}

export function circuitStateString(s: CircuitState): string {
  switch (s) {
    case CircuitState.Closed:
      return 'closed';
    case CircuitState.Open:
      return 'open';
    case CircuitState.HalfOpen:
      return 'half-open';
    default:
      return 'unknown';
  }
}

export interface CircuitBreakerConfig {
  failureThreshold: number;
  successThreshold: number;
  /** Milliseconds. */
  resetTimeout: number;
}

export function defaultCircuitBreakerConfig(): CircuitBreakerConfig {
  return { failureThreshold: 5, successThreshold: 2, resetTimeout: 30_000 };
}

/** Per-pod circuit breaker: closed → open after N failures → half-open after the reset timeout. */
export class CircuitBreaker {
  private state = CircuitState.Closed;
  private failureCount = 0;
  private successCount = 0;
  private lastFailure = 0;
  private readonly config: CircuitBreakerConfig;

  constructor(
    readonly name: string,
    cfg: CircuitBreakerConfig,
    private readonly logger: Logger,
  ) {
    this.config = {
      failureThreshold: cfg.failureThreshold > 0 ? cfg.failureThreshold : 5,
      successThreshold: cfg.successThreshold > 0 ? cfg.successThreshold : 2,
      resetTimeout: cfg.resetTimeout > 0 ? cfg.resetTimeout : 30_000,
    };
  }

  getState(): CircuitState {
    if (this.state === CircuitState.Open && Date.now() - this.lastFailure >= this.config.resetTimeout) {
      return CircuitState.HalfOpen;
    }
    return this.state;
  }

  async execute<T>(ctx: Context, fn: (ctx: Context) => Promise<T>): Promise<T> {
    if (this.state === CircuitState.Open) {
      if (Date.now() - this.lastFailure >= this.config.resetTimeout) {
        this.state = CircuitState.HalfOpen;
        this.successCount = 0;
        this.logger.info('circuit breaker half-open, probing', { pod: this.name });
      } else {
        throw new CircuitOpenError(this.name);
      }
    }
    const currentState = this.state;
    let result: T;
    try {
      result = await fn(ctx);
    } catch (err) {
      // A cancelled caller is not the pod's fault.
      if (ctx.err() === Canceled) throw err;
      this.failureCount++;
      this.lastFailure = Date.now();
      if (currentState === CircuitState.HalfOpen) {
        this.state = CircuitState.Open;
        this.logger.warn('circuit breaker re-opened', { pod: this.name, error: (err as Error).message });
      } else if (this.failureCount >= this.config.failureThreshold) {
        this.state = CircuitState.Open;
        this.logger.warn('circuit breaker opened', {
          pod: this.name,
          failures: this.failureCount,
          threshold: this.config.failureThreshold,
        });
      }
      throw err;
    }
    if (currentState === CircuitState.HalfOpen) {
      this.successCount++;
      if (this.successCount >= this.config.successThreshold) {
        this.state = CircuitState.Closed;
        this.failureCount = 0;
        this.successCount = 0;
        this.logger.info('circuit breaker closed', { pod: this.name });
      }
    } else {
      this.failureCount = 0;
    }
    return result;
  }
}
