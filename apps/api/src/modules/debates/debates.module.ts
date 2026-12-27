import { Module } from '@nestjs/common';
import { MarketplaceModule } from '@/marketplace/marketplace.module';
import { DebatesController } from '@/modules/debates/debates.controller';
import { DebatesService } from '@/modules/debates/debates.service';

@Module({ imports: [MarketplaceModule], controllers: [DebatesController], providers: [DebatesService] })
export class DebatesModule {}
