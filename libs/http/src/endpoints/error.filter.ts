import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException, Inject, Logger } from '@nestjs/common';
import type { Response } from 'express';
import type { Answer } from '@/answers/answer';
import { ApiError } from '@/answers/api-error';
import { ERRORS_ANYWHERE, type ErrorCode } from '@/answers/catalogue';
import { errorsOf } from '@/endpoints/endpoint';
import { type ApiRequest, type CallState, callOf } from '@/endpoints/request';
import { API_OPTIONS, type ApiOptions } from '@/options';

/** Postgres is not there, is starting or closed the connection: worth trying again, unlike a bug. */
const DATABASE_DOWN = /^(ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|57P0[123]|08\d{3}|53\d{3})$/;

/** Every refusal, with the one form of every answer. What really happened goes to the log with the request id. */
@Catch()
export class ErrorFilter implements ExceptionFilter {
  private readonly logger = new Logger('Api');

  constructor(@Inject(API_OPTIONS) private readonly options: ApiOptions) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const response = http.getResponse<Response>();
    const call = callOf(http.getRequest<ApiRequest>());
    const error = this.documented(call, toApiError(exception));
    call.code = error.code;
    if (error.status >= 500) this.logger.error(`${call.requestId} ${call.operation ?? ''} ${error.code}: ${describe(error.cause ?? exception)}`);
    if (response.headersSent) {
      // A stream had already started: nothing readable can be added to it.
      response.end();
      return;
    }
    for (const [name, value] of Object.entries(error.headers)) response.setHeader(name, value);
    const answer: Answer<unknown> = { status: error.status, message: error.message, code: error.code, data: error.data };
    response.status(error.status).json(answer);
  }

  /** In the tests, an endpoint may only refuse with what its documentation says. */
  private documented({ endpoint }: CallState, error: ApiError): ApiError {
    if (!this.options.checkAnswers || !endpoint) return error;
    if (ERRORS_ANYWHERE.includes(error.code) || errorsOf(endpoint).includes(error.code)) return error;
    const cause = new Error(`${endpoint.method} ${endpoint.path} refuses with "${error.code}", which it does not document`);
    return new ApiError('internal_error', { message: cause.message, cause });
  }
}

export function toApiError(exception: unknown): ApiError {
  if (exception instanceof ApiError) return exception;
  if (exception instanceof HttpException) return new ApiError(codeOf(exception.getStatus(), exception.message));
  const code = (exception as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && DATABASE_DOWN.test(code)) return new ApiError('database_unavailable', { cause: exception });
  return new ApiError('internal_error', { cause: exception });
}

/** What Nest and Express refuse on their own: an address nobody has, a body they cannot read. */
function codeOf(status: number, message: string): ErrorCode {
  if (status === 404) return 'route_not_found';
  if (status === 413) return 'body_too_large';
  if (status === 400 && /JSON|body/i.test(message)) return 'invalid_json';
  return status < 500 ? 'invalid_input' : 'internal_error';
}

function describe(error: unknown): string {
  return error instanceof Error ? (error.stack ?? error.message) : String(error);
}

