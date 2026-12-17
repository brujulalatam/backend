import { sleep, type Context } from '@/common/context';
import { CodePodCrashed, CodePodError, CodePodSpawnFailed, CodePodTimeout, JsonRpcError } from '@/jsonrpc/jsonrpc';
import { CircuitOpenError } from '@/resilience/circuit-breaker';

export interface RetryConfig {
  maxRetries: number;
  /** Milliseconds. */
  baseDelay: number;
  /** Milliseconds. */
  maxDelay: number;
}

export function defaultRetryConfig(): RetryConfig {
  return { maxRetries: 0, baseDelay: 100, maxDelay: 5000 };
}

/** Runs fn with exponential backoff and full jitter, retrying only retryable errors. */
export async function retry<T>(ctx: Context, cfg: RetryConfig, fn: (ctx: Context) => Promise<T>): Promise<T> {
  if (cfg.maxRetries <= 0) return fn(ctx);
  let lastErr: unknown;
  for (let attempt = 0; attempt <= cfg.maxRetries; attempt++) {
    try {
      return await fn(ctx);
    } catch (err) {
      lastErr = err;
    }
    if (ctx.err()) throw lastErr;
    if (!isRetryable(lastErr)) throw lastErr;
    if (attempt === cfg.maxRetries) break;
    const ok = await sleep(backoffDelay(attempt, cfg.baseDelay, cfg.maxDelay), ctx);
    if (!ok) throw lastErr;
  }
  throw lastErr;
}

export function isRetryable(err: unknown): boolean {
  if (err === undefined || err === null) return false;
  if (err instanceof CircuitOpenError) return false;
  if (err instanceof JsonRpcError) {
    switch (err.code) {
      case CodePodCrashed:
      case CodePodTimeout:
      case CodePodError:
      case CodePodSpawnFailed:
        return true;
      default:
        return false;
    }
  }
  return true;
}

/** base * 2^attempt capped at max, then a uniform random value in [0, delay). */
export function backoffDelay(attempt: number, base: number, max: number): number {
  let delay = base;
  for (let i = 0; i < attempt; i++) {
    delay *= 2;
    if (delay > max) {
      delay = max;
      break;
    }
  }
  if (delay > 0) delay = Math.floor(Math.random() * delay);
  return delay;
}
