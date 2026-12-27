import { type DynamicModule, Global, Module } from '@nestjs/common';
import { APP_FILTER, APP_INTERCEPTOR, DiscoveryModule } from '@nestjs/core';
import { AnswerInterceptor } from '@/endpoints/answer.interceptor';
import { ErrorFilter } from '@/endpoints/error.filter';
import { RateLimiter } from '@/limits/rate-limiter';
import { ApiDocument } from '@/openapi/api-document';
import { DocsController } from '@/openapi/docs.controller';
import { API_OPTIONS, type ApiOptions } from '@/options';

/** What every endpoint stands on: the one form of the answers, limits, and the documentation. */
@Global()
@Module({})
export class ApiHttpModule {
  static forRoot(options: ApiOptions): DynamicModule {
    return {
      module: ApiHttpModule,
      imports: [DiscoveryModule],
      controllers: [DocsController],
      providers: [
        { provide: API_OPTIONS, useValue: options },
        RateLimiter,
        ApiDocument,
        { provide: APP_FILTER, useClass: ErrorFilter },
        { provide: APP_INTERCEPTOR, useClass: AnswerInterceptor },
      ],
      exports: [API_OPTIONS, RateLimiter, ApiDocument],
    };
  }
}
