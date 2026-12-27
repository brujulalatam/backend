import { z } from 'zod';

/** Puts what a field is, and one value it could have, next to its type. Swagger shows both. */
export function doc<T extends z.ZodType>(schema: T, description: string, example?: unknown): T {
  return schema.meta({ description, ...(example === undefined ? {} : { example }) });
}

export const isoTime = (description: string) => doc(z.string(), description, '2026-12-27T14:05:00.000Z');

/** A path or query parameter that has to match a pattern. */
export function identifier(pattern: RegExp, description: string, example: string) {
  return z.string().trim().regex(pattern).meta({ description, example });
}

export function text(description: string, example: string, max = 500) {
  return z.string().trim().min(1).max(max).meta({ description, example });
}

export const unixTime = (description: string) => z.number().meta({ description: `${description} In seconds since 1970.`, example: 1_797_000_000 });

export const link = (description: string, example = 'https://stellar.expert/explorer/testnet') => z.string().meta({ description, example });

/** What a list takes. */
export function pageQuery(max = 100, standard = 25) {
  return z.object({
    limit: doc(z.coerce.number().int().min(1).max(max).default(standard), `How many to bring, up to ${max}.`, standard),
    offset: doc(z.coerce.number().int().min(0).default(0), 'How many to skip.', 0),
  });
}

export const PageQuery = pageQuery();

export type PageWindow = z.output<typeof PageQuery>;

/** What a list answers. */
export function pageSchema<T extends z.ZodType>(item: T) {
  return z.object({
    items: z.array(item).meta({ description: 'This page.' }),
    total: z.number().int().meta({ description: 'How many there are in total.', example: 140 }),
    limit: z.number().int().meta({ description: 'How many were asked for.', example: 25 }),
    offset: z.number().int().meta({ description: 'How many were skipped.', example: 0 }),
  });
}
