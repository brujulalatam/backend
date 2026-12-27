import { Module } from '@nestjs/common';
import { MarketplaceModule } from '@/marketplace/marketplace.module';
import { TransactionsController } from '@/modules/transactions/transactions.controller';
import { TransactionsService } from '@/modules/transactions/transactions.service';

@Module({ imports: [MarketplaceModule], controllers: [TransactionsController], providers: [TransactionsService] })
export class TransactionsModule {}
