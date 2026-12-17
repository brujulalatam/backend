/**
 * Errors that reach the client with FastAPI's shapes.
 *
 * `HttpError` is `fastapi.HTTPException`: the body is `{"detail": <detail>}`
 * and `detail` may be a string or any JSON value. `RateLimitError` is
 * slowapi's `RateLimitExceeded`, answered as `{"error": "Rate limit exceeded: ..."}`.
 */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly detail: unknown,
    readonly headers: Record<string, string> = {},
  ) {
    super(typeof detail === 'string' ? detail : JSON.stringify(detail));
    this.name = 'HttpError';
  }
}

export class RateLimitError extends Error {
  constructor(readonly limit: string) {
    super(`Rate limit exceeded: ${limit}`);
    this.name = 'RateLimitError';
  }
}

/** A pydantic-style validation error item, as FastAPI renders it in a 422. */
export interface ValidationIssue {
  type: string;
  loc: (string | number)[];
  msg: string;
  input: unknown;
  ctx?: Record<string, unknown>;
}

export class RequestValidationError extends Error {
  constructor(readonly issues: ValidationIssue[]) {
    super('Request validation failed');
    this.name = 'RequestValidationError';
  }
}
