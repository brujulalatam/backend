import type { FieldError } from '@/answers/answer';
import { ERROR_CODES, type ErrorCode } from '@/answers/catalogue';

export interface ApiErrorOptions {
  /** Says more than the sentence of the catalogue. Never put personal data or secrets here. */
  message?: string;
  /** What explains the refusal, for programs. */
  data?: Record<string, unknown>;
  /** The fields that are not valid; they end up in `data.errors`. */
  errors?: FieldError[];
  /** Seconds to wait; also sent as `Retry-After`. */
  retryAfter?: number;
  headers?: Record<string, string>;
  /** What really happened. Goes to the log, never to the answer. */
  cause?: unknown;
}

/** A refusal. `code` decides the status and the sentence. */
export class ApiError extends Error {
  readonly status: number;
  readonly data: Record<string, unknown> | null;
  readonly headers: Record<string, string>;

  constructor(
    readonly code: ErrorCode,
    options: ApiErrorOptions = {},
  ) {
    super(options.message ?? ERROR_CODES[code].message, { cause: options.cause });
    this.name = 'ApiError';
    this.status = ERROR_CODES[code].status;
    const data = {
      ...options.data,
      ...(options.errors ? { errors: options.errors } : {}),
      ...(options.retryAfter === undefined ? {} : { retry_after_seconds: options.retryAfter }),
    };
    this.data = Object.keys(data).length ? data : null;
    this.headers = { ...options.headers, ...(options.retryAfter === undefined ? {} : { 'Retry-After': String(options.retryAfter) }) };
  }
}

/** One field that is not valid, when only the code can tell. */
export function invalidField(field: string, message: string, code = 'invalid'): ApiError {
  return new ApiError('invalid_input', { errors: [{ field, code, message }] });
}
