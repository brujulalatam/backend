import { Module } from '@nestjs/common';
import { MarketplaceModule } from '@/marketplace/marketplace.module';
import { StatusController } from '@/modules/status/status.controller';
import { StatusService } from '@/modules/status/status.service';

@Module({ imports: [MarketplaceModule], controllers: [StatusController], providers: [StatusService] })
export class StatusModule {}
