import { Module } from '@nestjs/common';
import { MarketplaceModule } from '@/marketplace/marketplace.module';
import { PaymentViews } from '@/modules/payments/payment-views';
import { PaymentsController } from '@/modules/payments/payments.controller';
import { PaymentsService } from '@/modules/payments/payments.service';

@Module({ imports: [MarketplaceModule], controllers: [PaymentsController], providers: [PaymentsService, PaymentViews], exports: [PaymentViews] })
export class PaymentsModule {}
