import { Module } from '@nestjs/common';
import { MarketplaceModule } from '@/marketplace/marketplace.module';
import { EscrowRunner } from '@/modules/escrows/escrow-runner.service';
import { EscrowsController } from '@/modules/escrows/escrows.controller';
import { EscrowsService } from '@/modules/escrows/escrows.service';

@Module({ imports: [MarketplaceModule], controllers: [EscrowsController], providers: [EscrowsService, EscrowRunner] })
export class EscrowsModule {}
