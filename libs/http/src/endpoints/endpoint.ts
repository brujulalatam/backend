import {
  applyDecorators,
  type CanActivate,
  Controller,
  createParamDecorator,
  type ExecutionContext,
  HttpCode,
  RequestMapping,
  RequestMethod,
  SetMetadata,
  type Type,
  UseGuards,
} from '@nestjs/common';
import type { z } from 'zod';
import { type ErrorCode, SUCCESS_CODES, type SuccessCode } from '@/answers/catalogue';
import { BeginGuard, InputGuard } from '@/endpoints/input.guard';
import { ENDPOINT, RESOURCE } from '@/endpoints/metadata';
import { type ApiRequest, callOf } from '@/endpoints/request';

export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** Who may call an endpoint: the guards that check it, and how the documentation tells it. */
export interface AccessPolicy {
  /** One sentence: what the caller has to be or bring. */
  description: string;
  guards: Type<CanActivate>[];
  /** The security scheme of the documentation; none for what is open to anyone. */
  security?: 'walletSession' | 'githubSession' | 'botKey';
  /** What the guards answer when they refuse. */
  errors: readonly ErrorCode[];
  /** Check the input before asking who calls: a paid call must not be charged for a body that is not valid. */
  inputFirst?: boolean;
}

export const PUBLIC: AccessPolicy = { description: 'Open to anyone.', guards: [], errors: [] };

/** An answer that is not the standard one: a stream of events, a file, a redirect. */
export interface RawAnswer {
  status?: number;
  contentType: string;
  description: string;
  example?: unknown;
}

type Schema = z.ZodType | undefined;

/** Everything there is to say about one endpoint. The decorator runs it, and Swagger is written from it. */
export interface Endpoint<P extends Schema = Schema, Q extends Schema = Schema, B extends Schema = Schema, A extends Schema = Schema> {
  method: Method;
  /** Inside the resource: '/', '/:id'. */
  path: string;
  /** A few words: what it does. */
  summary: string;
  /** When to use it, what happens, what to do next. */
  description: string;
  access: AccessPolicy;
  /** Per address: `20/minute`. */
  limit?: string;
  params?: P;
  query?: Q;
  body?: B;
  /** The schema of `data`. */
  answer?: A;
  /** Instead of `answer`, when the answer is not the standard one. */
  raw?: RawAnswer;
  success?: SuccessCode;
  /** The sentence of the answer when it goes well. */
  message: string;
  /** What this endpoint refuses with, besides what its access and its input already do. */
  errors?: readonly ErrorCode[];
  /** Headers worth knowing about, in the request or in the answer. */
  headers?: { in: 'request' | 'answer'; name: string; description: string }[];
  /** False for what machines ask for all the time: it would only fill the record of operations. */
  record?: boolean;
}

export type AnyEndpoint = Endpoint;

/** Keeps the schemas' types, so `InputOf` and `AnswerOf` can read them. */
export function defineEndpoint<
  P extends Schema = undefined,
  Q extends Schema = undefined,
  B extends Schema = undefined,
  A extends Schema = undefined,
>(endpoint: Endpoint<P, Q, B, A>): Endpoint<P, Q, B, A> {
  return endpoint;
}

type OutputOf<S> = S extends z.ZodType ? z.output<S> : Record<string, never>;

/** What a handler receives: `{ params, query, body }`, already checked. */
export type InputOf<E> = E extends Endpoint<infer P, infer Q, infer B, Schema>
  ? { params: OutputOf<P>; query: OutputOf<Q>; body: OutputOf<B> }
  : never;

export type AnswerOf<E> = E extends Endpoint<Schema, Schema, Schema, infer A> ? OutputOf<A> : never;

/** One resource of the API: its address and what Swagger says about it. */
export interface Resource {
  /** `payments`, under `/api/v2`. */
  path: string;
  /** How Swagger groups it. */
  title: string;
  /** What it is, for somebody who has never seen it. */
  description: string;
  /** A fixed address outside of `/api/v2`, for what another system already calls. */
  root?: string;
}

export const API_PREFIX = 'api/v2';

export function ApiResource(resource: Resource): ClassDecorator {
  return applyDecorators(SetMetadata(RESOURCE, resource), Controller(resource.root ?? `${API_PREFIX}/${resource.path}`)) as ClassDecorator;
}

export function statusOf(endpoint: AnyEndpoint): number {
  return endpoint.raw?.status ?? SUCCESS_CODES[endpoint.success ?? 'ok'].status;
}

/** Route, status, access, limits, validation, the standard answer and the documentation, from one description. */
export function ApiEndpoint(endpoint: AnyEndpoint): MethodDecorator {
  const { access } = endpoint;
  const guards = access.inputFirst ? [BeginGuard, InputGuard, ...access.guards] : [BeginGuard, ...access.guards, InputGuard];
  return applyDecorators(
    SetMetadata(ENDPOINT, endpoint),
    RequestMapping({ method: RequestMethod[endpoint.method], path: endpoint.path }),
    HttpCode(statusOf(endpoint)),
    UseGuards(...guards),
  );
}

/** What was sent, checked: `@Input() input: InputOf<typeof createPayment>`. */
export const Input = createParamDecorator((_: unknown, context: ExecutionContext) => {
  return callOf(context.switchToHttp().getRequest<ApiRequest>()).input;
});

/** Everything the endpoint can refuse with: what is its own, and what its access, its input and its limit add. */
export function errorsOf(endpoint: AnyEndpoint): ErrorCode[] {
  const { access, limit, params, query, body, errors = [] } = endpoint;
  const checksInput = Boolean(params || query || body);
  return [
    ...new Set<ErrorCode>([
      ...(checksInput ? (['invalid_input'] as const) : []),
      ...access.errors,
      ...errors,
      ...(limit ? (['too_many_requests'] as const) : []),
      'internal_error',
    ]),
  ];
}
