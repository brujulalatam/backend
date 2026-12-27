import { Module } from '@nestjs/common';
import { MarketplaceModule } from '@/marketplace/marketplace.module';
import { MessagesController } from '@/modules/messages/messages.controller';
import { MessagesService } from '@/modules/messages/messages.service';

@Module({ imports: [MarketplaceModule], controllers: [MessagesController], providers: [MessagesService] })
export class MessagesModule {}
