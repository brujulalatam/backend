import { randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { NextFunction, Request, Response } from 'express';
import { statusOf } from '@/endpoints/endpoint';
import { callOf } from '@/endpoints/request';
import { OPERATION_RECORDER, type OperationRecorder } from '@/operations/recorder';
import { API_OPTIONS, type ApiOptions } from '@/options';

/** GitHub's own limit for a delivery; a report of a whole project comes close. */
const BODY_LIMIT = '25mb';
const REQUEST_ID = /^[A-Za-z0-9-]{8,64}$/;

/** What a browser may read of an answer, besides its body. */
const EXPOSED_HEADERS = ['X-Request-Id', 'Retry-After', 'PAYMENT-REQUIRED', 'PAYMENT-RESPONSE'];

/**
 * Everything around the endpoints: bodies, CORS, security headers, the id of each request and its line in the
 * record of operations. The server and the tests call the same function.
 */
export function setUpApi(app: NestExpressApplication): void {
  const options = app.get<ApiOptions>(API_OPTIONS);
  const recorder = app.get<OperationRecorder>(OPERATION_RECORDER, { strict: false });
  app.use((request: Request, response: Response, next: NextFunction) => {
    begin(request, response);
    response.once('close', () => record(recorder, request, response));
    next();
  });
  app.useBodyParser('json', { limit: BODY_LIMIT });
  app.useBodyParser('urlencoded', { limit: BODY_LIMIT, extended: true });
  app.enableCors({
    origin: options.allowedOrigins,
    // Browsers send Bearer tokens to the API, never cookies.
    credentials: false,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    exposedHeaders: EXPOSED_HEADERS,
  });
}

function begin(request: Request, response: Response): void {
  const call = callOf(request);
  const sent = request.header('x-request-id') ?? '';
  call.requestId = REQUEST_ID.test(sent) ? sent : randomUUID();
  call.startedAt = Date.now();
  response.setHeader('X-Request-Id', call.requestId);
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('X-Frame-Options', 'DENY');
  response.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
}

function record(recorder: OperationRecorder, request: Request, response: Response): void {
  const { requestId, startedAt, endpoint, operation, caller, code } = callOf(request);
  if (!operation || endpoint?.record === false) return;
  recorder.record({
    requestId,
    operation,
    method: request.method,
    caller: caller ?? null,
    target: Object.values(request.params).flat().join('/') || null,
    status: response.statusCode || (endpoint ? statusOf(endpoint) : 0),
    code: code ?? 'ok',
    durationMs: Date.now() - startedAt,
    at: new Date(startedAt),
  });
}
