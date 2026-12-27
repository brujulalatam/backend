import { type MiddlewareConsumer, Module, type NestModule } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { SESSION_TOKENS, SessionTokens } from '@/marketplace/auth/session-tokens';
import { WalletAuthService } from '@/marketplace/auth/wallet-auth.service';
import { loadMarketplaceSettings, MARKETPLACE_SETTINGS } from '@/marketplace/config/settings';
import { KnowledgeService } from '@/marketplace/hebbian/knowledge-store';
import { ApprovedWalletGuard, WalletAuthGuard, X402Guard } from '@/marketplace/http/guards';
import { AuthGate, FrontDoorOriginGate, SecurityHeaders } from '@/marketplace/http/middlewares';
import { RateLimiter } from '@/marketplace/http/rate-limiter';
import { MarketplaceRouterFilter } from '@/marketplace/http/router-exception.filter';
import { DeliveryService } from '@/marketplace/escrow-v2/delivery.service';
import { EscrowKeeper } from '@/marketplace/escrow-v2/escrow-keeper';
import { EscrowEventIndexer } from '@/marketplace/escrow-v2/event-indexer';
import { McpClient } from '@/marketplace/mcp/mcp-client';
import { PmController } from '@/marketplace/pm/pm.controller';
import { PmService } from '@/marketplace/pm/pm.service';
import { RefundSweeperScheduler } from '@/marketplace/refunds/refund-sweeper.scheduler';
import { A2AController } from '@/marketplace/routes/a2a.controller';
import { AccessController } from '@/marketplace/routes/access.controller';
import { AccountController } from '@/marketplace/routes/account.controller';
import { AgentsController } from '@/marketplace/routes/agents.controller';
import { EscrowV2Controller } from '@/marketplace/routes/escrow-v2.controller';
import { HebbianController } from '@/marketplace/routes/hebbian.controller';
import { HireController } from '@/marketplace/routes/hire.controller';
import { PaymentsController } from '@/marketplace/routes/payments.controller';
import { StellarHealth, SystemController } from '@/marketplace/routes/system.controller';
import { TeamController } from '@/marketplace/routes/team.controller';
import { VerifyController } from '@/marketplace/routes/verify.controller';
import { StellarChain } from '@/marketplace/stellar/chain';
import { EscrowClient } from '@/marketplace/stellar/escrow';
import { EvidenceClient } from '@/marketplace/stellar/evidence';
import { Identity8004, StellarAccounts } from '@/marketplace/stellar/identity';
import { Orchestrator } from '@/marketplace/stellar/orchestrator';
import { ToolRegistry } from '@/marketplace/stellar/tool-registry';
import { ContractsV2 } from '@/marketplace/stellar/v2/contracts-v2';
import { EscrowV2Store } from '@/marketplace/store/escrow-v2-store';
import { TaskRecords } from '@/marketplace/store/task-records';
import { TaskStore } from '@/marketplace/store/task-store';
import { PaymentsKeeper } from '@/marketplace/trustless-work/payments.keeper';
import { PaymentsService } from '@/marketplace/trustless-work/payments.service';
import { PaymentsStore } from '@/marketplace/trustless-work/payments.store';
import { TrustlessWorkClient } from '@/marketplace/trustless-work/trustless-work.client';
import { EscrowPayments } from '@/marketplace/x402/escrow-payments';
import { Estimates } from '@/marketplace/x402/estimates';
import { X402Service } from '@/marketplace/x402/x402.service';

/**
 * The Agent Brújula marketplace API: the port of the FastAPI orchestrator
 * (`api/server.py` and the `research_agent` package). Paths, bodies, status
 * codes, headers and SSE formats are the original's; `POST /api/pm` moved
 * here from the dashboard. The database pool comes from the global
 * `DatabaseModule`; the tables from `marketplaceMigrations`.
 */
export const MARKETPLACE_CONTROLLERS = [
  SystemController,
  HireController,
  TeamController,
  A2AController,
  AccountController,
  AccessController,
  AgentsController,
  VerifyController,
  HebbianController,
  PmController,
  EscrowV2Controller,
  PaymentsController,
];

@Module({
  controllers: MARKETPLACE_CONTROLLERS,
  providers: [
    { provide: MARKETPLACE_SETTINGS, useFactory: () => loadMarketplaceSettings() },
    { provide: SESSION_TOKENS, useFactory: () => SessionTokens.fromEnv() },
    { provide: APP_FILTER, useClass: MarketplaceRouterFilter },
    TaskStore,
    TaskRecords,
    StellarChain,
    Orchestrator,
    ToolRegistry,
    EscrowClient,
    EvidenceClient,
    Identity8004,
    StellarAccounts,
    X402Service,
    EscrowPayments,
    Estimates,
    McpClient,
    KnowledgeService,
    RateLimiter,
    WalletAuthService,
    X402Guard,
    WalletAuthGuard,
    ApprovedWalletGuard,
    StellarHealth,
    PmService,
    RefundSweeperScheduler,
    ContractsV2,
    EscrowV2Store,
    EscrowEventIndexer,
    EscrowKeeper,
    DeliveryService,
    TrustlessWorkClient,
    PaymentsStore,
    PaymentsService,
    PaymentsKeeper,
  ],
})
export class MarketplaceModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    // Outermost first, as the Starlette stack ran them.
    consumer.apply(FrontDoorOriginGate, AuthGate, SecurityHeaders).forRoutes(...MARKETPLACE_CONTROLLERS);
  }
}
