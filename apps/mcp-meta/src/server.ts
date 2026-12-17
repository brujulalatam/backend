import { AgentIndex } from '@/a2a/agent-index';
import { A2AHandler } from '@/a2a/handler';
import { MemoryTaskStore, defaultTaskStoreConfig } from '@/a2a/taskstore';
import { ApiCore } from '@/api/api-core';
import { KeyAuthenticator, TieredRateLimiter, type Authenticator, type RateLimiter } from '@/api/auth';
import { CompositeAuthenticator, JwtAuthenticator } from '@/api/jwt-auth';
import { ApiServer } from '@/api/server';
import { Canceled, Context } from '@/common/context';
import { Logger, type LogLevel } from '@/common/logger';
import { parseConfig, usage, validateConfig } from '@/config/config';
import { dataDir, podsDir } from '@/config/paths';
import { Deployer } from '@/deploy/deploy';
import { DeployStore } from '@/deploy/store';
import { McpHandler } from '@/mcp/handler';
import { Version } from '@/mcp/protocol';
import { Registry } from '@/registry/registry';
import { Router } from '@/router/router';
import { CliContainerBackend, DrunRuntime } from '@/runtime/drun';
import { SorobanReadonlyRuntime } from '@/runtime/soroban-readonly';
import { RuntimeRegistry } from '@/supervisor/runtime-adapter';
import { Supervisor } from '@/supervisor/supervisor';
import { SseTransport } from '@/transport/sse';
import { StdioTransport } from '@/transport/stdio';
import type { Transport } from '@/transport/transport';

/** strconv.ParseFloat-like: a plain decimal/exponent number, else the default. */
export function envFloat(name: string, defaultVal: number, env: NodeJS.ProcessEnv = process.env): number {
  const v = env[name] ?? '';
  if (v === '') return defaultVal;
  if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(v) && !/^[+-]?(inf|infinity)$/i.test(v)) return defaultVal;
  return /inf/i.test(v) ? (v.startsWith('-') ? -Infinity : Infinity) : Number(v);
}

/** CORS origins: the two local dashboards plus CORS_ALLOWED_ORIGINS (comma-separated). */
export function allowedOrigins(env: NodeJS.ProcessEnv = process.env): string[] {
  const origins = ['http://localhost:3002', 'http://localhost:3000'];
  for (const o of (env.CORS_ALLOWED_ORIGINS ?? '').split(',')) {
    const trimmed = o.trim();
    if (trimmed !== '') origins.push(trimmed);
  }
  return origins;
}

/** Auth from the environment, as Go's main: AUTH_ENABLED=true for API keys, KEYCLOAK_URL adds JWT. */
export async function buildAuth(logger: Logger, env: NodeJS.ProcessEnv = process.env): Promise<{ authenticator?: Authenticator; rateLimiter?: RateLimiter }> {
  const keycloakURL = env.KEYCLOAK_URL ?? '';
  if (env.AUTH_ENABLED !== 'true' && keycloakURL === '') {
    logger.info('auth disabled (dev mode) — set AUTH_ENABLED=true or KEYCLOAK_URL');
    return {};
  }
  const auths: Authenticator[] = [];
  const apiAuth = new KeyAuthenticator('X-API-Key');
  if (env.AUTH_FREE_KEY) {
    apiAuth.registerKey(env.AUTH_FREE_KEY, { id: 'free-user', name: 'Free Tier', tier: 'free' });
    logger.info('registered free tier API key');
  }
  if (env.AUTH_PAID_KEY) {
    apiAuth.registerKey(env.AUTH_PAID_KEY, { id: 'paid-user', name: 'Paid Tier', tier: 'paid' });
    logger.info('registered paid tier API key');
  }
  auths.push(apiAuth);
  if (keycloakURL !== '') {
    const realm = env.KEYCLOAK_REALM || 'mcp-meta';
    const clientID = env.KEYCLOAK_CLIENT_ID || 'mcp-meta-web';
    const requireClientID = (env.REQUIRE_CLIENT_ID ?? '').toLowerCase() !== 'false';
    auths.push(await JwtAuthenticator.create(keycloakURL, realm, requireClientID ? clientID : ''));
    logger.info('keycloak JWT auth enabled', { url: keycloakURL, realm, require_client_id: requireClientID });
  }
  const freeRate = envFloat('RATE_LIMIT_FREE', 0.014, env);
  const paidRate = envFloat('RATE_LIMIT_PAID', 0.14, env);
  const rateLimiter = new TieredRateLimiter(
    {
      free: { rate: freeRate, burst: Math.trunc(freeRate * 5) + 1 },
      paid: { rate: paidRate, burst: Math.trunc(paidRate * 5) + 1 },
    },
    (tenantID) => apiAuth.getTenantById(tenantID)?.tier ?? 'free',
  );
  logger.info('auth enabled', { rate_free_per_sec: freeRate, rate_paid_per_sec: paidRate });
  return { authenticator: new CompositeAuthenticator(...auths), rateLimiter };
}

/** The server mode of mcp-meta (Go: runServer). */
export async function runServer(argv: string[]): Promise<void> {
  let cfg;
  try {
    cfg = parseConfig(argv);
  } catch (err) {
    throw new Error(`parse config: ${(err as Error).message}`, { cause: err });
  }
  if (cfg.showHelp) {
    process.stdout.write(usage());
    return;
  }
  if (cfg.showVersion) {
    process.stdout.write(`mcp-meta ${Version}\n`);
    return;
  }
  try {
    validateConfig(cfg);
  } catch (err) {
    throw new Error(`invalid config: ${(err as Error).message}`, { cause: err });
  }

  const logger = new Logger({ level: cfg.logLevel as LogLevel, json: cfg.logJson });
  const reg = new Registry({ podsDir: podsDir() });
  logger.info('loading manifests', { path: cfg.manifestsPath });
  try {
    reg.loadManifests(cfg.manifestsPath);
  } catch (err) {
    throw new Error(`load manifests: ${(err as Error).message}`, { cause: err });
  }
  const errs = reg.validate();
  if (errs.length > 0) {
    for (const e of errs) logger.error('manifest validation error', { error: e });
    throw new Error(`manifest validation failed with ${errs.length} errors`);
  }
  if (cfg.validateOnly) {
    const tools = reg.allTools();
    logger.info('manifests validated successfully', { tools: tools.length });
    for (const tool of tools) process.stdout.write(`  - ${tool.name}: ${tool.description ?? ''}\n`);
    return;
  }

  const sup = new Supervisor(logger);
  const runtimeRegistry = new RuntimeRegistry(logger);
  // Go linked drun's Docker backend in-process; the port drives a Docker-compatible CLI.
  const docker = new CliContainerBackend('docker', process.env.MCP_META_CONTAINER_BIN || 'docker');
  if (await docker.available()) {
    runtimeRegistry.registerDrunBackend('docker', new DrunRuntime(docker, logger));
    logger.info('runtime backend registered', { backend: 'docker' });
  } else {
    logger.debug('docker daemon not running');
  }
  runtimeRegistry.registerDrunBackend('soroban', new SorobanReadonlyRuntime(logger));
  logger.info('runtime backend registered', { backend: 'soroban' });
  sup.setRuntimeRegistry(runtimeRegistry);

  const podsToWarm = reg.podsToPreWarm();
  if (podsToWarm.length > 0) {
    logger.info('prewarming pods', { count: podsToWarm.length });
    try {
      await sup.preWarmPods(Context.background(), podsToWarm);
    } catch (err) {
      logger.warn('some pods failed to prewarm', { error: (err as Error).message });
    }
  }

  const rtr = new Router(reg, sup, logger);
  sup.setInterPodHandlerWithContract((ctx, sourcePod, targetTool, args, contract) => rtr.internalCallWithContract(ctx, sourcePod, targetTool, args, contract));
  const handler = new McpHandler(reg, rtr, sup, logger);

  const [ctx, cancel] = Context.background().withCancel();
  const onSignal = (signal: NodeJS.Signals) => {
    logger.info('received signal, shutting down', { signal });
    cancel();
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  const embeddingURL = process.env.EMBEDDING_URL || 'http://localhost:1234/v1';
  const agentIndex = await AgentIndex.create(reg, embeddingURL, logger);
  // Always created: cost tracking needs it even without A2A agents.
  const taskStore = new MemoryTaskStore(defaultTaskStoreConfig());
  let a2aHandler: A2AHandler | undefined;
  if (agentIndex.hasAgents()) {
    a2aHandler = new A2AHandler(taskStore, rtr, agentIndex, logger);
    logger.info('A2A agent support enabled', { agents: reg.allAgentPods().length });
  }

  const deployDataDir = dataDir();
  let deployer: Deployer | undefined;
  try {
    const deployStore = DeployStore.open(deployDataDir);
    deployer = new Deployer(deployStore, reg, logger);
    logger.info('marketplace deploy enabled', { data_dir: deployDataDir });
  } catch (err) {
    logger.warn('marketplace deploy store not available', { error: (err as Error).message });
  }

  const { authenticator, rateLimiter } = await buildAuth(logger);

  if (cfg.transport === 'api') {
    const core = new ApiCore(reg, rtr, handler, logger, {
      host: cfg.host,
      port: cfg.port,
      agentIndex,
      a2aHandler,
      taskStore,
      deployer,
      authenticator,
      rateLimiter,
      allowedOrigins: allowedOrigins(),
      trustProxy: (process.env.TRUST_PROXY ?? '').toLowerCase() === 'true',
    });
    const apiServer = new ApiServer(core);
    logger.info('mcp-meta API server started', { version: Version, host: cfg.host, port: cfg.port });
    apiServer.start().catch((err: Error) => {
      logger.error('API server error', { error: err.message });
      cancel();
    });
    await ctx.whenDone();
    const deadline = Date.now() + 5_000;
    try {
      await apiServer.shutdown(5_000);
    } catch (err) {
      logger.error('API server shutdown error', { error: (err as Error).message });
    }
    taskStore.stop();
    const [shutdownCtx, shutdownCancel] = Context.background().withDeadline(deadline);
    try {
      await sup.shutdown(shutdownCtx);
    } catch (err) {
      logger.error('supervisor shutdown error', { error: (err as Error).message });
    } finally {
      shutdownCancel();
    }
  } else {
    let trans: Transport;
    if (cfg.transport === 'stdio') {
      const stdio = new StdioTransport();
      stdio.setLogger(logger);
      trans = stdio;
    } else {
      const sse = new SseTransport(cfg.host, cfg.port);
      sse.setLogger(logger);
      trans = sse;
      logger.info('starting SSE server', { host: cfg.host, port: cfg.port });
    }
    logger.info('mcp-meta started', { version: Version, transport: cfg.transport });
    try {
      await trans.start(ctx, handler);
    } catch (err) {
      if (err !== Canceled) throw new Error(`transport error: ${(err as Error).message}`, { cause: err });
    }
    logger.info('shutting down');
    const [shutdownCtx, shutdownCancel] = Context.background().withTimeout(5_000);
    try {
      await trans.shutdown(shutdownCtx);
    } catch (err) {
      logger.error('transport shutdown error', { error: (err as Error).message });
    }
    try {
      await sup.shutdown(shutdownCtx);
    } catch (err) {
      logger.error('supervisor shutdown error', { error: (err as Error).message });
    } finally {
      shutdownCancel();
    }
  }
  process.off('SIGINT', onSignal);
  process.off('SIGTERM', onSignal);
  logger.info('shutdown complete');
}
