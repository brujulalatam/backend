import { type CallHandler, type ExecutionContext, Inject, Injectable, type NestInterceptor } from '@nestjs/common';
import type { Response } from 'express';
import { map, type Observable, tap } from 'rxjs';
import { z } from 'zod';
import type { Answer } from '@/answers/answer';
import { type AnyEndpoint, statusOf } from '@/endpoints/endpoint';
import { type ApiRequest, callOf } from '@/endpoints/request';
import { API_OPTIONS, type ApiOptions } from '@/options';

/** Puts what a handler returns in the one form of every answer. */
@Injectable()
export class AnswerInterceptor implements NestInterceptor {
  constructor(@Inject(API_OPTIONS) private readonly options: ApiOptions) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const call = callOf(context.switchToHttp().getRequest<ApiRequest>());
    const { endpoint } = call;
    if (!endpoint) return next.handle();
    call.code = endpoint.success ?? 'ok';
    if (endpoint.raw) return next.handle().pipe(tap((sent) => this.typeOf(context, endpoint, sent)));
    return next.handle().pipe(map((data: unknown) => this.answer(endpoint, data ?? null)));
  }

  /** Text a handler returned; one that wrote the response itself already said what it is. */
  private typeOf(context: ExecutionContext, { raw }: AnyEndpoint, sent: unknown): void {
    if (typeof sent === 'string') context.switchToHttp().getResponse<Response>().setHeader('Content-Type', raw!.contentType);
  }

  private answer(endpoint: AnyEndpoint, data: unknown): Answer<unknown> {
    if (this.options.checkAnswers) this.check(endpoint, data);
    return { status: statusOf(endpoint), message: endpoint.message, code: endpoint.success ?? 'ok', data };
  }

  /** What is sent has to be what is documented. As JSON, because that is what the client gets. */
  private check(endpoint: AnyEndpoint, data: unknown): void {
    const sent: unknown = JSON.parse(JSON.stringify(data));
    // Without an answer in the documentation there is nothing to say: `data` is null.
    const result = (endpoint.answer ?? z.null()).safeParse(sent);
    if (result.success) return;
    const problems = result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`);
    throw new Error(`The answer of ${endpoint.method} ${endpoint.path} is not the documented one: ${problems.join('; ')}`);
  }
}
