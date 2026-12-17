import { describe, expect, it } from 'vitest';
import { Canceled, Context } from '@/common/context';
import { discardLogger } from '@/common/logger';
import { CodeContractMismatch, CodeInvalidParams, CodeMethodNotFound, CodePodCrashed, CodePodTimeout, JsonRpcError } from '@/jsonrpc/jsonrpc';
import {
  CircuitBreaker,
  CircuitOpenError,
  CircuitState,
  circuitStateString,
  defaultCircuitBreakerConfig,
} from '@/resilience/circuit-breaker';
import { backoffDelay, isRetryable, retry } from '@/resilience/retry';

// Go: internal/resilience/circuitbreaker_test.go and retry_test.go.
const bg = () => Context.background();
const ok = async () => undefined;
const failWith = (err: unknown) => async (): Promise<never> => {
  throw err;
};
const sleepMs = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('CircuitBreaker', () => {
  it('stays closed on success', async () => {
    const cb = new CircuitBreaker('test', defaultCircuitBreakerConfig(), discardLogger());
    await expect(cb.execute(bg(), ok)).resolves.toBeUndefined();
    expect(cb.getState()).toBe(CircuitState.Closed);
  });

  it('opens after the failure threshold and rejects calls', async () => {
    const cb = new CircuitBreaker('test', { failureThreshold: 3, successThreshold: 2, resetTimeout: 1000 }, discardLogger());
    const fail = new Error('fail');
    for (let i = 0; i < 3; i++) await cb.execute(bg(), failWith(fail)).catch(() => undefined);
    expect(cb.getState()).toBe(CircuitState.Open);

    let called = false;
    const err = await cb
      .execute(bg(), async () => {
        called = true;
      })
      .catch((e: unknown) => e);
    expect(called).toBe(false);
    expect(err).toBeInstanceOf(CircuitOpenError);
    expect((err as Error).message).toBe('circuit breaker is open: pod test');
  });

  it('half-open closes after enough successes', async () => {
    const cb = new CircuitBreaker('test', { failureThreshold: 2, successThreshold: 2, resetTimeout: 50 }, discardLogger());
    const fail = new Error('fail');
    for (let i = 0; i < 2; i++) await cb.execute(bg(), failWith(fail)).catch(() => undefined);
    expect(cb.getState()).toBe(CircuitState.Open);

    await sleepMs(60);
    expect(cb.getState()).toBe(CircuitState.HalfOpen);

    for (let i = 0; i < 2; i++) await expect(cb.execute(bg(), ok)).resolves.toBeUndefined();
    expect(cb.getState()).toBe(CircuitState.Closed);
  });

  it('half-open re-opens on failure', async () => {
    const cb = new CircuitBreaker('test', { failureThreshold: 1, successThreshold: 2, resetTimeout: 50 }, discardLogger());
    await cb.execute(bg(), failWith(new Error('fail'))).catch(() => undefined);
    await sleepMs(60);
    await cb.execute(bg(), failWith(new Error('fail again'))).catch(() => undefined);
    expect(cb.getState()).toBe(CircuitState.Open);
  });

  it('ignores context cancellation', async () => {
    const cb = new CircuitBreaker('test', { failureThreshold: 1, successThreshold: 1, resetTimeout: 1000 }, discardLogger());
    const [ctx, cancel] = bg().withCancel();
    cancel();
    await expect(cb.execute(ctx, failWith(Canceled))).rejects.toBe(Canceled);
    expect(cb.getState()).toBe(CircuitState.Closed);
  });

  it('success resets the failure count', async () => {
    const cb = new CircuitBreaker('test', { failureThreshold: 3, successThreshold: 1, resetTimeout: 1000 }, discardLogger());
    const fail = new Error('fail');
    await cb.execute(bg(), failWith(fail)).catch(() => undefined);
    await cb.execute(bg(), failWith(fail)).catch(() => undefined);
    await cb.execute(bg(), ok);
    await cb.execute(bg(), failWith(fail)).catch(() => undefined);
    await cb.execute(bg(), failWith(fail)).catch(() => undefined);
    expect(cb.getState()).toBe(CircuitState.Closed);
  });

  it('state strings and defaults match Go', () => {
    expect([CircuitState.Closed, CircuitState.Open, CircuitState.HalfOpen].map(circuitStateString)).toEqual(['closed', 'open', 'half-open']);
    expect(circuitStateString(9 as CircuitState)).toBe('unknown');
    expect(defaultCircuitBreakerConfig()).toEqual({ failureThreshold: 5, successThreshold: 2, resetTimeout: 30_000 });
  });
});

describe('Retry', () => {
  it('does not retry on success', async () => {
    let calls = 0;
    await retry(bg(), { maxRetries: 3, baseDelay: 1, maxDelay: 0 }, async () => {
      calls++;
    });
    expect(calls).toBe(1);
  });

  it('recovers after transient failures', async () => {
    let calls = 0;
    await retry(bg(), { maxRetries: 3, baseDelay: 1, maxDelay: 5 }, async () => {
      calls++;
      if (calls < 3) throw new JsonRpcError(CodePodCrashed, 'crashed');
    });
    expect(calls).toBe(3);
  });

  it('stops on a non-retryable error', async () => {
    let calls = 0;
    await expect(
      retry(bg(), { maxRetries: 3, baseDelay: 1, maxDelay: 0 }, async () => {
        calls++;
        throw new JsonRpcError(CodeMethodNotFound, 'not found');
      }),
    ).rejects.toThrow('not found');
    expect(calls).toBe(1);
  });

  it('stops on an open circuit', async () => {
    let calls = 0;
    const err = await retry(bg(), { maxRetries: 3, baseDelay: 1, maxDelay: 0 }, async () => {
      calls++;
      throw new CircuitOpenError('p');
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CircuitOpenError);
    expect(calls).toBe(1);
  });

  it('respects context cancellation', async () => {
    const [ctx, cancel] = bg().withCancel();
    let calls = 0;
    await expect(
      retry(ctx, { maxRetries: 5, baseDelay: 1, maxDelay: 0 }, async () => {
        calls++;
        if (calls === 2) cancel();
        throw new Error('transient');
      }),
    ).rejects.toThrow('transient');
    expect(calls).toBeLessThanOrEqual(3);
  });

  it('zero max retries calls once', async () => {
    let calls = 0;
    await expect(
      retry(bg(), { maxRetries: 0, baseDelay: 0, maxDelay: 0 }, async () => {
        calls++;
        throw new Error('fail');
      }),
    ).rejects.toThrow('fail');
    expect(calls).toBe(1);
  });

  it('backoff delay stays under the computed delay', () => {
    const base = 100;
    const max = 5000;
    for (let i = 0; i < 100; i++) expect(backoffDelay(0, base, max)).toBeLessThan(base);
    for (let i = 0; i < 100; i++) expect(backoffDelay(3, base, max)).toBeLessThan(800);
    for (let i = 0; i < 100; i++) expect(backoffDelay(20, base, max)).toBeLessThan(max);
  });

  it.each<[string, unknown, boolean]>([
    ['nil', undefined, false],
    ['circuit open', new CircuitOpenError('p'), false],
    ['pod crashed', new JsonRpcError(CodePodCrashed, ''), true],
    ['pod timeout', new JsonRpcError(CodePodTimeout, ''), true],
    ['method not found', new JsonRpcError(CodeMethodNotFound, ''), false],
    ['invalid params', new JsonRpcError(CodeInvalidParams, ''), false],
    ['contract mismatch', new JsonRpcError(CodeContractMismatch, ''), false],
    ['unknown error', new Error('something'), true],
  ])('IsRetryable: %s', (_name, err, expected) => {
    expect(isRetryable(err)).toBe(expected);
  });
});
