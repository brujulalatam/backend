import { Module } from '@nestjs/common';
import { MarketplaceModule } from '@/marketplace/marketplace.module';
import { ListingsController } from '@/modules/listings/listings.controller';
import { ListingsService } from '@/modules/listings/listings.service';

@Module({ imports: [MarketplaceModule], controllers: [ListingsController], providers: [ListingsService] })
export class ListingsModule {}
