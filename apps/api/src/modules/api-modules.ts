import { AgentsModule } from '@/modules/agents/agents.module';
import { DebatesModule } from '@/modules/debates/debates.module';
import { DisputesModule } from '@/modules/disputes/disputes.module';
import { EscrowsModule } from '@/modules/escrows/escrows.module';
import { HiresModule } from '@/modules/hires/hires.module';
import { KnowledgeModule } from '@/modules/knowledge/knowledge.module';
import { ListingsModule } from '@/modules/listings/listings.module';
import { MessagesModule } from '@/modules/messages/messages.module';
import { OperationsModule } from '@/modules/operations/operations.module';
import { PaymentsModule } from '@/modules/payments/payments.module';
import { PlansModule } from '@/modules/plans/plans.module';
import { ProfilesModule } from '@/modules/profiles/profiles.module';
import { SessionsModule } from '@/modules/sessions/sessions.module';
import { StatusModule } from '@/modules/status/status.module';
import { TeamsModule } from '@/modules/teams/teams.module';
import { TransactionsModule } from '@/modules/transactions/transactions.module';
import { VerificationsModule } from '@/modules/verifications/verifications.module';
import { WalletsModule } from '@/modules/wallets/wallets.module';

/** The resources of the marketplace, in the order the documentation shows them. */
export const API_MODULES = [
  SessionsModule,
  WalletsModule,
  ProfilesModule,
  AgentsModule,
  PaymentsModule,
  DisputesModule,
  EscrowsModule,
  TransactionsModule,
  VerificationsModule,
  PlansModule,
  ListingsModule,
  HiresModule,
  TeamsModule,
  DebatesModule,
  MessagesModule,
  KnowledgeModule,
  StatusModule,
  OperationsModule,
];
