import type { z } from 'zod';
import { badRequest } from '@/errors';

/** The parsed value, or 400 `invalid-request`. */
export function parse<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const result = schema.safeParse(value);
  if (!result.success) throw badRequest();
  return result.data;
}
