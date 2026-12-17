import { Module, type DynamicModule } from '@nestjs/common';
import type { ApiCore } from '@/api/api-core';
import { ApiModule } from '@/api/api.module';

@Module({})
export class AppModule {
  static forRoot(core: ApiCore): DynamicModule {
    return { module: AppModule, imports: [ApiModule.forRoot(core)] };
  }
}
