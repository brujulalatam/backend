import { Module } from '@nestjs/common';
import { SESSION_TOKENS, SessionTokens } from '@/marketplace/auth/session-tokens';
import { loadMarketplaceSettings, MARKETPLACE_SETTINGS } from '@/marketplace/config/settings';
import { DeliveryService } from '@/marketplace/escrow-v2/delivery.service';
import { EscrowKeeper } from '@/marketplace/escrow-v2/escrow-keeper';
import { EscrowEventIndexer } from '@/marketplace/escrow-v2/event-indexer';
import { KnowledgeService } from '@/marketplace/hebbian/knowledge-store';
import { McpClient } from '@/marketplace/mcp/mcp-client';
import { RefundSweeperScheduler } from '@/marketplace/refunds/refund-sweeper.scheduler';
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
import { PaymentFlow } from '@/marketplace/trustless-work/payment-flow';
import { PaymentsKeeper } from '@/marketplace/trustless-work/payments.keeper';
import { PaymentsStore } from '@/marketplace/trustless-work/payments.store';
import { TrustlessWorkClient } from '@/marketplace/trustless-work/trustless-work.client';
import { EscrowPayments } from '@/marketplace/x402/escrow-payments';
import { Estimates } from '@/marketplace/x402/estimates';
import { Settlements } from '@/marketplace/x402/settlements';
import { X402Service } from '@/marketplace/x402/x402.service';

/** What the modules of the API share. The rest is only used in here. */
const SHARED = [
  MARKETPLACE_SETTINGS,
  SESSION_TOKENS,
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
  Settlements,
  McpClient,
  KnowledgeService,
  ContractsV2,
  EscrowV2Store,
  EscrowEventIndexer,
  DeliveryService,
  PaymentsStore,
  PaymentFlow,
];

/**
 * The engine of the marketplace: agents, escrows, payments and what runs on its own (the keepers, the indexer and
 * the refund sweeper). It has no endpoints: those are in `src/modules`. The pool comes from the global
 * `DatabaseModule` and the tables from `marketplaceMigrations`.
 */
@Module({
  providers: [
    { provide: MARKETPLACE_SETTINGS, useFactory: () => loadMarketplaceSettings() },
    { provide: SESSION_TOKENS, useFactory: () => SessionTokens.fromEnv() },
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
    Settlements,
    McpClient,
    KnowledgeService,
    RefundSweeperScheduler,
    ContractsV2,
    EscrowV2Store,
    EscrowEventIndexer,
    EscrowKeeper,
    DeliveryService,
    TrustlessWorkClient,
    PaymentsStore,
    PaymentFlow,
    PaymentsKeeper,
  ],
  exports: SHARED,
})
export class MarketplaceModule {}
