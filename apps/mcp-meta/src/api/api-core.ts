import { randomBytes } from 'node:crypto';
import type { AgentIndex } from '@/a2a/agent-index';
import type { A2AHandler } from '@/a2a/handler';
import type { TaskStore } from '@/a2a/taskstore';
import { AuthFailTracker, KeyAuthenticator, ephemeralTenant, type Authenticator, type RateLimiter } from '@/api/auth';
import type { Logger } from '@/common/logger';
import type { Deployer } from '@/deploy/deploy';
import type { McpHandler } from '@/mcp/handler';
import type { Registry } from '@/registry/registry';
import type { CostTracker, Router } from '@/router/router';

export interface ApiConfig {
  host: string;
  port: number;
  authenticator?: Authenticator;
  rateLimiter?: RateLimiter;
  agentIndex?: AgentIndex;
  a2aHandler?: A2AHandler;
  taskStore?: TaskStore;
  deployer?: Deployer;
  allowedOrigins?: string[];
  /** Take the client IP from X-Real-IP / X-Forwarded-For (off by default, as in Go). */
  trustProxy?: boolean;
}

/** "eph-" + 64 hex characters. */
export function generateEphemeralKey(): string {
  return 'eph-' + randomBytes(32).toString('hex');
}

function isCostTracker(v: unknown): v is CostTracker {
  return typeof (v as CostTracker | undefined)?.recordCost === 'function';
}

/** Everything the HTTP layer needs (Go: api.Server's fields). Provided to Nest under this class token. */
export class ApiCore {
  readonly logger: Logger;
  readonly auth: Authenticator;
  readonly rateLimiter?: RateLimiter;
  readonly allowedOrigins: Set<string>;
  readonly failTracker = new AuthFailTracker(5, 15 * 60_000);
  readonly agentIndex?: AgentIndex;
  readonly a2aHandler?: A2AHandler;
  readonly taskStore?: TaskStore;
  readonly deployer?: Deployer;
  readonly trustProxy: boolean;
  readonly host: string;
  readonly port: number;

  constructor(
    readonly registry: Registry,
    readonly router: Router,
    readonly mcpHandler: McpHandler | undefined,
    logger: Logger,
    cfg: ApiConfig,
    stderr: NodeJS.WritableStream = process.stderr,
  ) {
    this.logger = logger.with({ component: 'api-server' });
    this.allowedOrigins = new Set(cfg.allowedOrigins ?? []);
    this.agentIndex = cfg.agentIndex;
    this.a2aHandler = cfg.a2aHandler;
    this.taskStore = cfg.taskStore;
    this.deployer = cfg.deployer;
    this.rateLimiter = cfg.rateLimiter;
    this.trustProxy = cfg.trustProxy ?? false;
    this.host = cfg.host;
    this.port = cfg.port;
    if (isCostTracker(cfg.taskStore)) router.setCostTracker(cfg.taskStore);
    if (cfg.authenticator) {
      this.auth = cfg.authenticator;
    } else {
      const randomKey = generateEphemeralKey();
      this.logger.warn('no auth configured — generated ephemeral API key', { key: randomKey });
      stderr.write(`EPHEMERAL_API_KEY=${randomKey}\n`);
      const ephAuth = new KeyAuthenticator('X-API-Key');
      ephAuth.registerKey(randomKey, ephemeralTenant());
      this.auth = ephAuth;
    }
  }

  stop(): void {
    this.failTracker.stop();
  }
}
