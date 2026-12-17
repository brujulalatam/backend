/** Injection token of the shared `pg` pool. */
export const PG_POOL = Symbol('PG_POOL');

/** Injection token of the Drizzle database bound to the shared pool. */
export const DRIZZLE = Symbol('DRIZZLE');
