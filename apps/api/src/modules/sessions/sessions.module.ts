import { Module } from '@nestjs/common';
import { MarketplaceModule } from '@/marketplace/marketplace.module';
import { SessionsController } from '@/modules/sessions/sessions.controller';
import { SessionsService } from '@/modules/sessions/sessions.service';

@Module({ imports: [MarketplaceModule], controllers: [SessionsController], providers: [SessionsService] })
export class SessionsModule {}
