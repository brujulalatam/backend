import { HttpException } from '@nestjs/common';

/**
 * Every error of the module answers `{ "error": "<code>" }`, codes the dashboard and the bot map to
 * their own messages (`not-found`, `no-write`, `unauthorized`, `rate-limited`, `lease-lost`, ...).
 */
export class ApiError extends HttpException {
  constructor(
    status: number,
    readonly code: string,
  ) {
    super({ error: code }, status);
  }
}

export const badRequest = (code = 'invalid-request') => new ApiError(400, code);
export const unauthorized = () => new ApiError(401, 'unauthorized');
export const notFound = () => new ApiError(404, 'not-found');
export const notConfigured = () => new ApiError(503, 'not-configured');
