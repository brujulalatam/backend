import { Module } from '@nestjs/common';
import { MarketplaceModule } from '@/marketplace/marketplace.module';
import { KnowledgeController } from '@/modules/knowledge/knowledge.controller';
import { KnowledgeService } from '@/modules/knowledge/knowledge.service';

@Module({ imports: [MarketplaceModule], controllers: [KnowledgeController], providers: [KnowledgeService] })
export class KnowledgeModule {}
