import { Global, Module } from '@nestjs/common';
import { WalletAccess } from '@/access/wallet-access';
import { MarketplaceModule } from '@/marketplace/marketplace.module';

/** Who is asking. Global: the guards of every module need it. */
@Global()
@Module({ imports: [MarketplaceModule], providers: [WalletAccess], exports: [WalletAccess] })
export class AccessModule {}
