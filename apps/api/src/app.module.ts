import { Module, type DynamicModule } from '@nestjs/common';
import { CodeReviewModule } from '@brujula/code-review';
import { DatabaseModule } from '@brujula/database';
import type { ApiConfig } from '@/config';
import { HealthController } from '@/health/health.controller';
import { MarketplaceModule } from '@/marketplace/marketplace.module';

@Module({})
export class AppModule {
  static forRoot(config: ApiConfig): DynamicModule {
    return {
      module: AppModule,
      imports: [DatabaseModule.forRoot({ url: config.databaseUrl }), MarketplaceModule, CodeReviewModule],
      controllers: [HealthController],
    };
  }
}
