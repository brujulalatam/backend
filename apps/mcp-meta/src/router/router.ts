import { DeadlineExceeded, type Context } from '@/common/context';
import { formatGoDuration } from '@/common/go-json';
import type { Logger } from '@/common/logger';
import { contextLogger } from '@/correlation/correlation';
import {
  CodeCircularCall,
  CodeContractMismatch,
  CodeMethodNotFound,
  CodePodCrashed,
  CodePodError,
  CodePodSpawnFailed,
  CodePodTimeout,
  JsonRpcError,
  type ContractExpectation,
} from '@/jsonrpc/jsonrpc';
import { CircuitBreakerState, RetryTotal, ToolCallDuration, ToolCallsTotal } from '@/metrics/metrics';
import type { CircuitBreakerSpec, PodSpec, ToolContract, ToolDef } from '@/registry/manifest';
import type { Registry } from '@/registry/registry';
import { CircuitBreaker, CircuitOpenError, defaultCircuitBreakerConfig } from '@/resilience/circuit-breaker';
import { defaultRetryConfig, retry, type RetryConfig } from '@/resilience/retry';
import { PodState, type ProgressListener } from '@/supervisor/pod';
import type { Supervisor } from '@/supervisor/supervisor';
import type { WarmPoolManager, WarmPoolStatus } from '@/supervisor/warm-pool';

export interface CostTracker {
  recordCost(contextID: string, toolFQN: string, podName: string, costStroops: number): void;
}

export const defaultMaxResponseSize = 1 << 20;

const callStackKey = Symbol('callStack');
const contextIdKey = Symbol('contextId');

export function getCallStack(ctx: Context): string[] {
  return ctx.value<string[]>(callStackKey) ?? [];
}

export function withCallStack(ctx: Context, stack: string[]): Context {
  return ctx.withValue(callStackKey, stack);
}

export function detectCircular(stack: string[], podName: string): boolean {
  return stack.includes(podName);
}

export function getContextId(ctx: Context): string {
  return ctx.value<string>(contextIdKey) ?? '';
}

export function withContextId(ctx: Context, contextID: string): Context {
  return ctx.withValue(contextIdKey, contextID);
}

/** Routes tool calls to pods with timeouts, retries and circuit breakers (Go: internal/router). */
export class Router {
  private warmPoolManager?: WarmPoolManager;
  private costTracker?: CostTracker;
  private readonly breakers = new Map<string, CircuitBreaker>();

  constructor(
    private readonly registry: Registry,
    private readonly supervisor: Supervisor,
    private readonly logger: Logger,
    warmPoolManager?: WarmPoolManager,
  ) {
    this.warmPoolManager = warmPoolManager;
  }

  setCostTracker(ct: CostTracker): void {
    this.costTracker = ct;
  }

  setWarmPoolManager(wpm: WarmPoolManager | undefined): void {
    this.warmPoolManager = wpm;
  }

  getWarmPoolManager(): WarmPoolManager | undefined {
    return this.warmPoolManager;
  }

  /** undefined when no warm pool manager is configured (the Go server returns nil). */
  getWarmPoolStatus(): Record<string, WarmPoolStatus> | undefined {
    return this.warmPoolManager?.status();
  }

  /** Global progress bus (the pool name is ignored, as in Go). */
  subscribePoolProgress(_poolName: string, listener: ProgressListener): () => void {
    return this.supervisor.subscribeProgress(listener);
  }

  async callTool(ctx: Context, toolName: string, args?: unknown): Promise<unknown> {
    const log = contextLogger(ctx, this.logger);
    let podSpec: PodSpec;
    let toolDef: ToolDef;
    try {
      ({ spec: podSpec, tool: toolDef } = this.registry.resolveTool(toolName));
    } catch {
      throw new JsonRpcError(CodeMethodNotFound, `tool not found: ${toolName}`);
    }
    const timeout = toolDef.timeout > 0 ? toolDef.timeout : podSpec.callTimeout;
    const retryCfg = this.buildRetryConfig(podSpec, toolDef);
    const outerTimeout = Math.max(timeout * (retryCfg.maxRetries + 1) * 2, timeout);
    let cancelOuter: (() => void) | undefined;
    if (ctx.deadline === undefined) {
      [ctx, cancelOuter] = ctx.withTimeout(outerTimeout);
    }
    try {
      this.warmPoolManager?.registerPool(podSpec.name, podSpec);
      let pool;
      try {
        pool = await this.supervisor.ensurePool(ctx, podSpec.name, podSpec);
      } catch (err) {
        throw new JsonRpcError(CodePodSpawnFailed, `failed to spawn pod pool ${podSpec.name}: ${(err as Error).message}`);
      }
      const cb = this.getOrCreateBreaker(podSpec.name, podSpec.circuitBreaker);
      const start = performance.now();
      let attempt = 0;
      let result: unknown;
      let callErr: unknown;
      try {
        result = await retry(ctx, retryCfg, async (rctx) => {
          if (attempt > 0) {
            RetryTotal.labels(toolName, String(attempt)).inc();
            log.info('retrying tool call', { tool: toolName, attempt });
          }
          attempt++;
          const [attemptCtx, attemptCancel] = rctx.withTimeout(timeout);
          try {
            return await cb.execute(attemptCtx, async (actx) => {
              const acquireStart = performance.now();
              let pod;
              let release;
              try {
                [pod, release] = pool.acquireWithTracking();
              } catch (acqErr) {
                throw new JsonRpcError(CodePodError, `no available pods in pool ${podSpec.name}: ${(acqErr as Error).message}`);
              }
              const acquireLatencyMs = Math.trunc(performance.now() - acquireStart);
              try {
                return await pod.call(actx, toolDef.name, args);
              } catch (err) {
                if (actx.err() === DeadlineExceeded) {
                  throw new JsonRpcError(CodePodTimeout, `tool ${toolName} timed out after ${formatGoDuration(timeout)}`);
                }
                if (pod.status().state === PodState.Crashed) {
                  throw new JsonRpcError(CodePodCrashed, `pod ${podSpec.name} crashed: ${(err as Error).message}`);
                }
                if (err instanceof JsonRpcError) throw err;
                throw new JsonRpcError(CodePodError, (err as Error).message);
              } finally {
                release();
                this.warmPoolManager?.recordCall(podSpec.name, acquireLatencyMs, acquireLatencyMs > 100);
              }
            });
          } finally {
            attemptCancel();
          }
        });
      } catch (err) {
        callErr = err;
      }
      ToolCallDuration.labels(toolName).observe((performance.now() - start) / 1000);
      if (callErr !== undefined) {
        ToolCallsTotal.labels(toolName, classifyErrorStatus(callErr)).inc();
        CircuitBreakerState.labels(podSpec.name).set(cb.getState());
        throw callErr;
      }
      ToolCallsTotal.labels(toolName, 'success').inc();
      CircuitBreakerState.labels(podSpec.name).set(cb.getState());
      if (this.costTracker) {
        const contextID = getContextId(ctx);
        if (contextID !== '') this.costTracker.recordCost(contextID, toolName, podSpec.name, 0);
      }
      return this.enforceResponseLimit(log, toolName, result, podSpec, toolDef);
    } finally {
      cancelOuter?.();
    }
  }

  private getOrCreateBreaker(podName: string, spec: CircuitBreakerSpec | undefined): CircuitBreaker {
    const existing = this.breakers.get(podName);
    if (existing) return existing;
    const cfg = defaultCircuitBreakerConfig();
    if (spec) {
      if (spec.failureThreshold > 0) cfg.failureThreshold = spec.failureThreshold;
      if (spec.resetTimeout > 0) cfg.resetTimeout = spec.resetTimeout;
      if (spec.successThreshold > 0) cfg.successThreshold = spec.successThreshold;
    }
    const cb = new CircuitBreaker(podName, cfg, this.logger);
    this.breakers.set(podName, cb);
    return cb;
  }

  buildRetryConfig(podSpec: PodSpec, toolDef: ToolDef): RetryConfig {
    const cfg = defaultRetryConfig();
    if (podSpec.retry) {
      if (podSpec.retry.maxRetries > 0) cfg.maxRetries = podSpec.retry.maxRetries;
      if (podSpec.retry.baseDelay > 0) cfg.baseDelay = podSpec.retry.baseDelay;
      if (podSpec.retry.maxDelay > 0) cfg.maxDelay = podSpec.retry.maxDelay;
    }
    if (toolDef.maxRetries && toolDef.maxRetries > 0) cfg.maxRetries = toolDef.maxRetries;
    if (toolDef.retryBaseDelay && toolDef.retryBaseDelay > 0) cfg.baseDelay = toolDef.retryBaseDelay;
    return cfg;
  }

  private enforceResponseLimit(log: Logger, toolName: string, result: unknown, podSpec: PodSpec, toolDef: ToolDef): unknown {
    let maxSize = podSpec.maxResponseSize ?? 0;
    if (toolDef.maxResponseSize && toolDef.maxResponseSize > 0) maxSize = toolDef.maxResponseSize;
    if (maxSize <= 0) maxSize = defaultMaxResponseSize;
    const raw = Buffer.from(result === undefined ? '' : JSON.stringify(result), 'utf8');
    if (raw.length <= maxSize) return result;
    log.warn('response truncated', { tool: toolName, original_size: raw.length, max_size: maxSize });
    return {
      _max_size: maxSize,
      _original_size: raw.length,
      _truncated: true,
      data: raw.subarray(0, maxSize).toString('utf8'),
    };
  }

  internalCall(ctx: Context, sourcePod: string, targetTool: string, args?: unknown): Promise<unknown> {
    return this.internalCallWithContract(ctx, sourcePod, targetTool, args, undefined);
  }

  async internalCallWithContract(
    ctx: Context,
    sourcePod: string,
    targetTool: string,
    args: unknown,
    expect: ContractExpectation | undefined,
  ): Promise<unknown> {
    let podSpec: PodSpec;
    let toolDef: ToolDef;
    try {
      ({ spec: podSpec, tool: toolDef } = this.registry.resolveTool(targetTool));
    } catch {
      throw new JsonRpcError(CodeMethodNotFound, `tool not found: ${targetTool}`);
    }
    if (expect) verifyContract(toolDef, expect);
    const stack = getCallStack(ctx);
    if (detectCircular(stack, podSpec.name)) {
      throw new JsonRpcError(CodeCircularCall, `circular call detected: [${stack.join(' ')}] -> ${podSpec.name}`);
    }
    return this.callTool(withCallStack(ctx, [...stack, sourcePod]), targetTool, args);
  }
}

export function classifyErrorStatus(err: unknown): string {
  if (err instanceof CircuitOpenError) return 'circuit_open';
  if (err instanceof JsonRpcError) {
    switch (err.code) {
      case CodePodTimeout:
        return 'timeout';
      case CodePodCrashed:
        return 'crashed';
      case CodeMethodNotFound:
        return 'not_found';
      default:
        return 'error';
    }
  }
  return 'error';
}

/** Throws a -32005 JsonRpcError when the tool does not satisfy the expected contract. */
export function verifyContract(toolDef: ToolDef, expect: ContractExpectation | undefined): void {
  if (!expect) return;
  if (!toolDef.contract) {
    if (expect.id || expect.schema_hash) {
      throw new JsonRpcError(CodeContractMismatch, `contract mismatch: tool ${toolDef.name} has no contract defined`, buildContractMismatchData(undefined, expect));
    }
    return;
  }
  const actual = toolDef.contract;
  if (expect.id && actual.id !== expect.id) {
    throw new JsonRpcError(
      CodeContractMismatch,
      `contract mismatch: expected ID ${JSON.stringify(expect.id)}, got ${JSON.stringify(actual.id)}`,
      buildContractMismatchData(actual, expect),
    );
  }
  if (expect.schema_hash && actual.schema_hash !== expect.schema_hash) {
    throw new JsonRpcError(CodeContractMismatch, `contract mismatch: schema hash mismatch for ${toolDef.name}`, buildContractMismatchData(actual, expect));
  }
  if (expect.version && !versionMatches(actual.version, expect.version)) {
    throw new JsonRpcError(
      CodeContractMismatch,
      `contract mismatch: expected version ${JSON.stringify(expect.version)}, got ${JSON.stringify(actual.version)}`,
      buildContractMismatchData(actual, expect),
    );
  }
}

/** {"actual": ..., "expected": ...} — a Go map, so keys are sorted. */
export function buildContractMismatchData(actual: ToolContract | undefined, expect: ContractExpectation): Record<string, unknown> {
  const expected: Record<string, string> = {};
  if (expect.id) expected.id = expect.id;
  if (expect.version) expected.version = expect.version;
  if (expect.schema_hash) expected.schema_hash = expect.schema_hash;
  const data: Record<string, unknown> = {};
  if (actual) {
    const a: Record<string, string> = { id: actual.id, version: actual.version };
    if (actual.schema_hash) a.schema_hash = actual.schema_hash;
    data.actual = a;
  }
  data.expected = expected;
  return data;
}

/** Exact match, or ^ (same major), ~ (same minor), >=, > constraints. */
export function versionMatches(actualVersion: string, expectedConstraint: string): boolean {
  if (actualVersion === '') return false;
  const prefixed = ['^', '~', '>=', '>'].some((p) => expectedConstraint.startsWith(p));
  if (!prefixed) return actualVersion === expectedConstraint;
  const actual = parseVersion(actualVersion);
  if (!actual) return false;
  if (expectedConstraint.startsWith('^')) {
    const exp = parseVersion(expectedConstraint.slice(1));
    if (!exp) return false;
    if (actual[0] !== exp[0]) return false;
    if (actual[1] < exp[1]) return false;
    if (actual[1] === exp[1] && actual[2] < exp[2]) return false;
    return true;
  }
  if (expectedConstraint.startsWith('~')) {
    const exp = parseVersion(expectedConstraint.slice(1));
    if (!exp) return false;
    if (actual[0] !== exp[0] || actual[1] !== exp[1]) return false;
    return actual[2] >= exp[2];
  }
  if (expectedConstraint.startsWith('>=')) {
    const exp = parseVersion(expectedConstraint.slice(2));
    if (!exp) return false;
    return compareVersions(actual, exp) >= 0;
  }
  if (expectedConstraint.startsWith('>')) {
    const exp = parseVersion(expectedConstraint.slice(1));
    if (!exp) return false;
    return compareVersions(actual, exp) > 0;
  }
  return false;
}

/** Splits "1.2.3" into [1, 2, 3]; each part is read like fmt.Sscanf("%d"). */
export function parseVersion(v: string): [number, number, number] | null {
  const parts = v.split('.');
  if (parts.length < 1 || parts.length > 3) return null;
  const result: [number, number, number] = [0, 0, 0];
  for (let i = 0; i < parts.length; i++) {
    const m = /^\s*([+-]?\d+)/.exec(parts[i]);
    if (!m) return null;
    result[i] = Number.parseInt(m[1], 10);
  }
  return result;
}

export function compareVersions(a: number[], b: number[]): number {
  for (let i = 0; i < 3; i++) {
    if (a[i] < b[i]) return -1;
    if (a[i] > b[i]) return 1;
  }
  return 0;
}
