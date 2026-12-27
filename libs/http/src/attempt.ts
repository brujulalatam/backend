/**
 * The result of `run`, or undefined when it throws: for what fails without a promise, such as `JSON.parse` or
 * `new URL`. It is the only `try` in the code; what returns a promise uses `.catch()`.
 */
export function attempt<T>(run: () => T): T | undefined {
  // eslint-disable-next-line no-restricted-syntax
  try {
    return run();
  } catch {
    return undefined;
  }
}

/** What the text says as JSON, or undefined when it is not JSON. */
export function parseJson(text: string): unknown {
  return attempt(() => JSON.parse(text) as unknown);
}

/** The message of anything that was thrown. */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
