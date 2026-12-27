import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { z } from 'zod';
import type { FieldError } from '@/answers/answer';
import { ApiError } from '@/answers/api-error';
import type { AnyEndpoint, Resource } from '@/endpoints/endpoint';
import { ENDPOINT, RESOURCE } from '@/endpoints/metadata';
import { type ApiRequest, callOf } from '@/endpoints/request';
import { RateLimiter } from '@/limits/rate-limiter';

/** `payments.create`: the resource and the handler. One inside another is `repositories.reports.create`. */
export function operationName(resource: Resource | undefined, handler: string): string {
  const names = (resource?.path ?? 'root').split('/').filter((part) => part && !part.startsWith(':'));
  return [...names, handler].join('.');
}

/** Notes which endpoint the request reached, before anything can refuse it. */
@Injectable()
export class BeginGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const call = callOf(context.switchToHttp().getRequest<ApiRequest>());
    call.endpoint = this.reflector.get<AnyEndpoint>(ENDPOINT, context.getHandler());
    call.operation = operationName(this.reflector.get<Resource>(RESOURCE, context.getClass()), context.getHandler().name);
    return true;
  }
}

/** Counts the call against the endpoint's limit and checks what was sent against its schemas. */
@Injectable()
export class InputGuard implements CanActivate {
  constructor(private readonly limiter: RateLimiter) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<ApiRequest>();
    const call = callOf(request);
    const { limit, params, query, body } = call.endpoint!;
    if (limit) this.limiter.hit(request, call.operation!, limit);
    const errors: FieldError[] = [];
    call.input = {
      params: check(params, request.params, errors),
      query: check(query, request.query, errors),
      body: check(body, request.body ?? {}, errors),
    };
    if (errors.length) throw new ApiError('invalid_input', { errors });
    return true;
  }
}

function check(schema: z.ZodType | undefined, value: unknown, errors: FieldError[]): unknown {
  if (!schema) return {};
  const result = schema.safeParse(value, { reportInput: true });
  if (result.success) return result.data;
  errors.push(...result.error.issues.flatMap(fieldErrors));
  return undefined;
}

function fieldErrors(issue: z.core.$ZodIssue): FieldError[] {
  const at = issue.path.map(String).join('.');
  if (issue.code === 'unrecognized_keys') {
    return issue.keys.map((key) => ({ field: at ? `${at}.${key}` : key, code: 'unknown', message: 'This field does not exist' }));
  }
  const missing = issue.code === 'invalid_type' && issue.input === undefined;
  return [{ field: at, code: missing ? 'required' : issue.code, message: missing ? 'This field is required' : issue.message }];
}
