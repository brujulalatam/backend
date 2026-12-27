import { Module } from '@nestjs/common';
import { MarketplaceModule } from '@/marketplace/marketplace.module';
import { DisputesController } from '@/modules/disputes/disputes.controller';
import { DisputesService } from '@/modules/disputes/disputes.service';
import { PaymentsModule } from '@/modules/payments/payments.module';

@Module({ imports: [MarketplaceModule, PaymentsModule], controllers: [DisputesController], providers: [DisputesService] })
export class DisputesModule {}
