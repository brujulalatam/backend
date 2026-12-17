function hasUnsafeChars(text: string): boolean {
  for (const char of text) {
    const code = char.charCodeAt(0);
    if (char === '\\' || code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** Where a sign-in goes when `returnTo` is missing or unsafe. */
export const DEFAULT_RETURN_TO = '/code-review';

/**
 * Only local dashboard paths: `//evil.example` and `/\evil.example` would leave the site. The check runs
 * on the normalized path too, because dot segments collapse into a protocol-relative URL:
 * `/.//evil.example` and `/a/..//evil.example` both become `//evil.example` (Lyzard's open-redirect fix).
 */
export function safeReturnTo(path: string | null | undefined, fallback = DEFAULT_RETURN_TO): string {
  if (!path || path.length > 300 || !path.startsWith('/') || hasUnsafeChars(path)) return fallback;
  let resolved: URL;
  try {
    resolved = new URL(path, 'http://dashboard.invalid');
  } catch {
    return fallback;
  }
  if (resolved.origin !== 'http://dashboard.invalid') return fallback;
  const local = `${resolved.pathname}${resolved.search}${resolved.hash}`;
  if (!local.startsWith('/') || local.startsWith('//') || hasUnsafeChars(local)) return fallback;
  return local;
}
