import { Module } from '@nestjs/common';
import { MarketplaceModule } from '@/marketplace/marketplace.module';
import { PlansController } from '@/modules/plans/plans.controller';
import { PlansService } from '@/modules/plans/plans.service';

@Module({ imports: [MarketplaceModule], controllers: [PlansController], providers: [PlansService] })
export class PlansModule {}
