import { randomBytes } from 'node:crypto';
import type { Context } from '@/common/context';
import type { Logger } from '@/common/logger';

const correlationKey = Symbol('correlation');

/** A random 16-byte hex request id. */
export function newCorrelationId(): string {
  return randomBytes(16).toString('hex');
}

export function correlationFromContext(ctx: Context): string {
  return ctx.value<string>(correlationKey) ?? '';
}

export function withCorrelationId(ctx: Context, id: string): Context {
  return ctx.withValue(correlationKey, id);
}

export function contextLogger(ctx: Context, logger: Logger): Logger {
  const id = correlationFromContext(ctx);
  return id ? logger.with({ request_id: id }) : logger;
}
