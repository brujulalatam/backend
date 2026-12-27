import { Module } from '@nestjs/common';
import { MarketplaceModule } from '@/marketplace/marketplace.module';
import { AgentsController } from '@/modules/agents/agents.controller';
import { AgentsService } from '@/modules/agents/agents.service';

@Module({ imports: [MarketplaceModule], controllers: [AgentsController], providers: [AgentsService] })
export class AgentsModule {}
