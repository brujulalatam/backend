import { Module } from '@nestjs/common';
import { MarketplaceModule } from '@/marketplace/marketplace.module';
import { HireRunner } from '@/modules/hires/hire-runner.service';
import { HireSettlements } from '@/modules/hires/hire-settlement.service';
import { HiresController } from '@/modules/hires/hires.controller';
import { HiresService } from '@/modules/hires/hires.service';

@Module({ imports: [MarketplaceModule], controllers: [HiresController], providers: [HiresService, HireRunner, HireSettlements] })
export class HiresModule {}
