import { Module } from '@nestjs/common';
import { MarketplaceModule } from '@/marketplace/marketplace.module';
import { WalletsController } from '@/modules/wallets/wallets.controller';
import { WalletsService } from '@/modules/wallets/wallets.service';

@Module({ imports: [MarketplaceModule], controllers: [WalletsController], providers: [WalletsService] })
export class WalletsModule {}
