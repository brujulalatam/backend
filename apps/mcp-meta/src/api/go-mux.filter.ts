import type { IncomingMessage, ServerResponse } from 'node:http';
import { Catch, NotFoundException, type ArgumentsHost, type ExceptionFilter } from '@nestjs/common';
import type { Logger } from '@/common/logger';
import { rawPath, rawQuery, urlPath } from '@/api/http';
import { allowedMethods, cleanPath } from '@/api/routes';
import { httpError, writeError } from '@/common/go-json';

function htmlEscape(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&#34;', "'": '&#39;' })[c]!);
}

/** Go's ServeMux answers for unmatched requests: 301 to the cleaned path, 405 with Allow, or 404. */
export function goNotFound(req: IncomingMessage, res: ServerResponse): void {
  const raw = rawPath(req);
  const cleaned = cleanPath(raw);
  if (cleaned !== raw && req.method !== 'CONNECT') {
    const query = rawQuery(req);
    const location = cleaned + (query ? '?' + query : '');
    res.setHeader('Location', location);
    if (req.method === 'GET' || req.method === 'HEAD') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.statusCode = 301;
      res.end(`<a href="${htmlEscape(location)}">Moved Permanently</a>.\n\n`);
    } else {
      res.statusCode = 301;
      res.end();
    }
    return;
  }
  const methods = allowedMethods(urlPath(req));
  if (methods.length > 0) {
    res.setHeader('Allow', methods.join(', '));
    httpError(res, 'Method Not Allowed', 405);
    return;
  }
  httpError(res, '404 page not found', 404);
}

/** Maps Nest's "no route" to Go's mux answers and any handler exception to the recovery middleware's 500. */
@Catch()
export class GoMuxFilter implements ExceptionFilter {
  constructor(private readonly logger: Logger) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const req = http.getRequest<IncomingMessage>();
    const res = http.getResponse<ServerResponse>();
    if (exception instanceof NotFoundException && exception.message.startsWith('Cannot ')) {
      goNotFound(req, res);
      return;
    }
    this.logger.error('panic recovered', { error: exception instanceof Error ? exception.message : String(exception), path: urlPath(req) });
    if (!res.headersSent) writeError(res, 500, 'internal server error');
    else res.destroy();
  }
}
