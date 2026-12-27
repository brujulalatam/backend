import { Module } from '@nestjs/common';
import { MarketplaceModule } from '@/marketplace/marketplace.module';
import { ProfilesController } from '@/modules/profiles/profiles.controller';
import { ProfilesService } from '@/modules/profiles/profiles.service';

@Module({ imports: [MarketplaceModule], controllers: [ProfilesController], providers: [ProfilesService] })
export class ProfilesModule {}
