import { vi } from 'vitest';

/** Makes the waits between two looks at the network pass at once. Longer timers are time limits, and stay. */
export function skipWaits(): void {
  const start = globalThis.setTimeout as (run: () => void, ms?: number, ...rest: unknown[]) => NodeJS.Timeout;
  // `fetch` hands its timers an argument: without the rest, they fail.
  const quick: typeof start = (run, ms = 0, ...rest) => start(run, ms >= 500 && ms <= 4_000 ? 0 : ms, ...rest);
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(quick as typeof setTimeout);
}
