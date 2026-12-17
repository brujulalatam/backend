import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException, Logger } from '@nestjs/common';
import type { Response } from 'express';
import { HttpError, RateLimitError, RequestValidationError } from '@/marketplace/http/errors';

/**
 * Renders errors from marketplace routes the way FastAPI did:
 * `{"detail": ...}` for HTTP errors, a 422 list for validation failures,
 * slowapi's `{"error": ...}` for rate limits and a plain-text 500 for
 * anything unexpected.
 */
@Catch()
export class DetailExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger('Marketplace');

  catch(exception: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();
    if (res.headersSent) {
      // A stream already started; nothing sensible can be sent any more.
      this.logger.error(`error after headers were sent: ${String(exception)}`);
      res.end();
      return;
    }
    // FastAPI built error responses from scratch, so headers a dependency
    // set for the success path (the x402 receipt) never reached them.
    res.removeHeader('PAYMENT-RESPONSE');

    if (exception instanceof HttpError) {
      for (const [name, value] of Object.entries(exception.headers)) res.setHeader(name, value);
      res.status(exception.status).json({ detail: exception.detail });
      return;
    }
    if (exception instanceof RequestValidationError) {
      res.status(422).json({ detail: exception.issues });
      return;
    }
    if (exception instanceof RateLimitError) {
      res.status(429).json({ error: exception.message });
      return;
    }
    if (exception instanceof HttpException) {
      const body = exception.getResponse();
      const detail =
        typeof body === 'string' ? body : ((body as { message?: unknown }).message ?? exception.message);
      res.status(exception.getStatus()).json({ detail });
      return;
    }
    this.logger.error(exception instanceof Error ? (exception.stack ?? exception.message) : String(exception));
    res.status(500).type('text/plain').send('Internal Server Error');
  }
}
