import { CodeReviewModule } from '@brujula/code-review';
import { DatabaseModule } from '@brujula/database';
import { ApiHttpModule } from '@brujula/http';
import { type DynamicModule, type MiddlewareConsumer, Module, type NestModule } from '@nestjs/common';
import { AccessModule } from '@/access/access.module';
import { FrontDoor } from '@/access/front-door';
import { type ApiConfig, apiOptions } from '@/config';
import { HealthController } from '@/health/health.controller';
import { MarketplaceModule } from '@/marketplace/marketplace.module';
import { API_MODULES } from '@/modules/api-modules';

@Module({})
export class AppModule implements NestModule {
  static forRoot(config: ApiConfig): DynamicModule {
    return {
      module: AppModule,
      imports: [
        DatabaseModule.forRoot({ url: config.databaseUrl }),
        ApiHttpModule.forRoot(apiOptions(config)),
        MarketplaceModule,
        AccessModule,
        ...API_MODULES,
        CodeReviewModule,
      ],
      controllers: [HealthController],
    };
  }

  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(FrontDoor).forRoutes('{*path}');
  }
}
