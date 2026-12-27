import { Module } from '@nestjs/common';
import { MarketplaceModule } from '@/marketplace/marketplace.module';
import { VerificationsController } from '@/modules/verifications/verifications.controller';
import { VerificationsService } from '@/modules/verifications/verifications.service';

@Module({ imports: [MarketplaceModule], controllers: [VerificationsController], providers: [VerificationsService] })
export class VerificationsModule {}
