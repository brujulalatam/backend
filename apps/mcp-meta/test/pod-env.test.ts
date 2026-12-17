// Tests for src/supervisor/pod-env.ts: the environment allowlist pod subprocesses inherit (no Go counterpart: the Go
// supervisor passed os.Environ() whole).
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from '@/common/context';
import { discardLogger } from '@/common/logger';
import { Pod } from '@/supervisor/pod';
import { DEFAULT_POD_ENV, podBaseEnv, podEnvAllowlist } from '@/supervisor/pod-env';
import { PodPool } from '@/supervisor/pool';
import { ENVPOD, ProcessTracker, podSpec } from '@test/helpers/proc-pods';

const bg = Context.background();
const logger = discardLogger();
const tracker = new ProcessTracker();
const cleanups: (() => Promise<void> | void)[] = [];
const win = process.platform === 'win32';

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  expect(await tracker.reap()).toEqual([]);
});

/** Sets process.env entries for one test. */
function setEnv(vars: Record<string, string | undefined>): void {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  cleanups.push(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

async function podEnv(extraEnv?: Record<string, string>, specEnv: Record<string, string> = {}): Promise<Record<string, string>> {
  const pod = await Pod.create('env-pod', podSpec({ name: 'env-pod', command: ['node', ENVPOD], env: specEnv, shutdownTimeout: 5000 }), logger, undefined, extraEnv);
  tracker.track(pod.pid());
  cleanups.push(() => pod.stop(bg));
  return ((await pod.call(bg, 'env')) as { env: Record<string, string> }).env;
}

describe('podEnvAllowlist', () => {
  it('keeps the default list when unset or blank', () => {
    expect(podEnvAllowlist(undefined)).toBe(DEFAULT_POD_ENV);
    expect(podEnvAllowlist('')).toBe(DEFAULT_POD_ENV);
    expect(podEnvAllowlist('  \t ')).toBe(DEFAULT_POD_ENV);
  });

  it('splits a comma list and drops blanks', () => {
    expect(podEnvAllowlist(' PATH, FOO_* ,,BAR ')).toEqual(['PATH', 'FOO_*', 'BAR']);
    expect(podEnvAllowlist('*')).toEqual(['*']);
  });

  it('never lists the orchestrator or session secrets by default', () => {
    const env = { ORCHESTRATOR_SECRET: 'o', SESSION_SECRET: 's', MCP_META_ADMIN_KEY: 'a', PATH: '/bin' };
    expect(podBaseEnv(env)).toEqual({ PATH: '/bin' });
  });

  it('forwards the variables the bundled pods read', () => {
    for (const name of ['OPENROUTER_API_KEY', 'LLM_MODEL', 'MCP_META_URL', 'MCP_META_API_KEY', 'TAVILY_API_KEY', 'DATABASE_URL', 'HTTPCLI_BIN']) {
      expect(DEFAULT_POD_ENV).toContain(name);
    }
  });
});

describe('podBaseEnv', () => {
  it('keeps exact names and prefix patterns only', () => {
    const env = { PATH: '/bin', HOME: '/root', LC_ALL: 'C', LC_CTYPE: 'UTF-8', PM_TOKEN: 't', PMX: 'no', SECRET: 'no', NODE_ENV: 'production' };
    expect(podBaseEnv(env)).toEqual({ PATH: '/bin', HOME: '/root', LC_ALL: 'C', LC_CTYPE: 'UTF-8', PM_TOKEN: 't', NODE_ENV: 'production' });
  });

  it('skips undefined values', () => {
    expect(podBaseEnv({ PATH: undefined, HOME: '/root' })).toEqual({ HOME: '/root' });
  });

  it('reads MCP_META_POD_ENV from the source', () => {
    const env = { MCP_META_POD_ENV: 'FOO,BAR_*', FOO: '1', BAR_X: '2', PATH: '/bin' };
    expect(podBaseEnv(env)).toEqual({ FOO: '1', BAR_X: '2' });
  });

  it('forwards everything with a lone star, as Go did', () => {
    const env = { A: '1', B: '2', MCP_META_POD_ENV: '*' };
    expect(podBaseEnv(env)).toEqual(env);
  });

  it('honours an explicit allowlist argument', () => {
    expect(podBaseEnv({ A: '1', B: '2' }, ['B'])).toEqual({ B: '2' });
  });

  it.runIf(win)('matches names case-insensitively on Windows', () => {
    expect(podBaseEnv({ Path: 'C:\\Windows', SYSTEMROOT: 'C:\\Windows', lc_all: 'C' })).toEqual({ Path: 'C:\\Windows', SYSTEMROOT: 'C:\\Windows', lc_all: 'C' });
  });

  it.skipIf(win)('matches names case-sensitively on POSIX', () => {
    expect(podBaseEnv({ Path: '/bin', PATH: '/usr/bin', lc_all: 'C' })).toEqual({ PATH: '/usr/bin' });
  });
});

describe('pod subprocess environment', () => {
  it('hides variables outside the allowlist from the pod', async () => {
    setEnv({ MCP_META_TEST_SECRET: 'do-not-leak', OPENROUTER_API_KEY: 'sk-test', MCP_META_POD_ENV: undefined });
    const env = await podEnv();
    expect(env.MCP_META_TEST_SECRET).toBeUndefined();
    expect(env.OPENROUTER_API_KEY).toBe('sk-test');
    const pathKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH');
    expect(pathKey).toBeDefined();
  });

  it('layers spec.env and the extra env over the base env', async () => {
    setEnv({ LLM_MODEL: 'from-process', MCP_META_POD_ENV: undefined });
    const env = await podEnv({ EXTRA: 'from-extra', SPEC_ONLY: 'overridden-by-extra' }, { LLM_MODEL: 'from-spec', SPEC_ONLY: 'from-spec' });
    expect(env.LLM_MODEL).toBe('from-spec');
    expect(env.EXTRA).toBe('from-extra');
    expect(env.SPEC_ONLY).toBe('overridden-by-extra');
  });

  it('forwards everything when MCP_META_POD_ENV is "*"', async () => {
    setEnv({ MCP_META_TEST_SECRET: 'visible', MCP_META_POD_ENV: '*' });
    const env = await podEnv();
    expect(env.MCP_META_TEST_SECRET).toBe('visible');
  });

  it('adds POD_REPLICA_ID for pool replicas', async () => {
    const pool = new PodPool('env-pool', podSpec({ name: 'env-pool', command: ['node', ENVPOD], shutdownTimeout: 5000, scaling: { minReplicas: 2, maxReplicas: 2, targetPending: 0, scaleDownDelay: 0 } }), logger, undefined, tracker.factory());
    cleanups.push(() => pool.shutdown(bg));
    await pool.start(bg);
    const replicas = new Set<string>();
    for (const status of pool.status()) expect(status.pid).toBeGreaterThan(0);
    for (let i = 0; i < 2; i++) replicas.add(((await pool.acquire().call(bg, 'env')) as { env: Record<string, string> }).env.POD_REPLICA_ID);
    expect([...replicas].sort()).toEqual(['env-pool-0', 'env-pool-1']);
  });
});
