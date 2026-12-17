import { existsSync } from 'node:fs';
import path from 'node:path';
import { Context } from '@/common/context';
import { discardLogger, type Logger } from '@/common/logger';
import type { TestResult } from '@/deploy/store';
import type { PodSpec } from '@/registry/manifest';
import { PodState, type PodInterface } from '@/supervisor/pod';
import { Supervisor } from '@/supervisor/supervisor';

export type { TestResult } from '@/deploy/store';

/** The smoke-test result plus the error that stopped it (Go returns both). */
export interface SmokeTestOutcome {
  result: TestResult;
  error?: Error;
}

export const SMOKE_TEST_TIMEOUT_MS = 30_000;

/**
 * Smoke-tests a freshly built pod (Go: deploy.Tester): spawns it as a subprocess, expects `ping` to answer
 * {"status":"ok"}, then calls every tool with {} and only fails when the pod crashes.
 *
 * Like Go, the throwaway Supervisor installs itself as the global progress handler.
 */
export class Tester {
  constructor(
    private readonly logger: Logger = discardLogger(),
    private readonly createSupervisor: (logger: Logger) => Supervisor = (logger) => new Supervisor(logger),
  ) {}

  async test(parent: Context, sourceDir: string, spec: PodSpec): Promise<SmokeTestOutcome> {
    const [ctx, cancel] = parent.withTimeout(SMOKE_TEST_TIMEOUT_MS);
    const result: TestResult = { ping: false, tools: {} };
    const sup = this.createSupervisor(this.logger);
    let release: (() => void) | undefined;
    try {
      const testSpec: PodSpec = { ...spec };
      if (testSpec.workdir === '') testSpec.workdir = sourceDir;
      if (spec.language === 'python') {
        const venvPython = path.join(sourceDir, '.venv', 'bin', 'python3');
        if (existsSync(venvPython) && testSpec.command.length >= 2) {
          testSpec.command = [venvPython, ...testSpec.command.slice(1)];
          this.logger.info('smoke test using venv python', { python: venvPython });
        }
      }
      if (testSpec.callTimeout === 0) testSpec.callTimeout = 20_000;
      if (testSpec.shutdownTimeout === 0) testSpec.shutdownTimeout = 5_000;

      let pool;
      try {
        pool = await sup.ensurePool(ctx, 'smoke-test-' + spec.name, testSpec);
      } catch (err) {
        return { result, error: new Error(`spawn pod: ${(err as Error).message}`) };
      }
      let pod: PodInterface;
      try {
        [pod, release] = pool.acquireWithTracking();
      } catch (err) {
        return { result, error: new Error(`acquire pod: ${(err as Error).message}`) };
      }

      this.logger.info('smoke test: ping', { agent: spec.name });
      let pingResult: unknown;
      try {
        pingResult = await pod.call(ctx, 'ping');
      } catch (err) {
        return { result, error: new Error(`ping failed: ${(err as Error).message}`) };
      }
      if (pingResult && typeof pingResult === 'object' && !Array.isArray(pingResult) && (pingResult as Record<string, unknown>).status === 'ok') {
        result.ping = true;
      }
      if (!result.ping) {
        return { result, error: new Error(`ping did not return status:ok, got: ${pingResult === undefined ? '' : JSON.stringify(pingResult)}`) };
      }

      for (const tool of spec.tools) {
        if (tool.name === 'ping' || tool.name === 'shutdown') continue;
        this.logger.info('smoke test: tool call', { agent: spec.name, tool: tool.name });
        let toolResult: unknown;
        try {
          toolResult = await pod.call(ctx, tool.name, {});
        } catch (err) {
          result.tools[tool.name] = `error: ${(err as Error).message}`;
          // Tools may need real arguments; only a crash fails the smoke test.
          if (pod.status().state === PodState.Crashed) {
            return { result, error: new Error(`pod crashed during tool ${tool.name}: ${(err as Error).message}`) };
          }
          continue;
        }
        if (toolResult === undefined) {
          result.tools[tool.name] = 'error: empty response';
          continue;
        }
        // A result carrying an "error" key still means the pod handled the request.
        result.tools[tool.name] = 'pass';
      }
      return { result };
    } finally {
      release?.();
      await sup.shutdown(Context.background()).catch(() => undefined);
      cancel();
    }
  }
}
