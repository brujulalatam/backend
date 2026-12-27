import { Module } from '@nestjs/common';
import { MarketplaceModule } from '@/marketplace/marketplace.module';
import { TeamsController } from '@/modules/teams/teams.controller';
import { TeamsService } from '@/modules/teams/teams.service';

@Module({ imports: [MarketplaceModule], controllers: [TeamsController], providers: [TeamsService] })
export class TeamsModule {}
