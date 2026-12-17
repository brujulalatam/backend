/**
 * The environment a pod subprocess inherits from mcp-meta.
 *
 * The Go supervisor passed its whole os.Environ() to subprocess pods. Pods can be uploaded through the marketplace, so
 * the port only forwards an allowlist: the OS basics a process needs, proxy/TLS settings, and the variables the bundled
 * pods read. spec.env and POD_REPLICA_ID are added on top by the caller. MCP_META_POD_ENV replaces the list
 * (comma-separated names; a trailing `*` matches a prefix; a lone `*` forwards everything, as Go did).
 */
export const DEFAULT_POD_ENV: readonly string[] = [
  // OS basics (POSIX and Windows).
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_*',
  'TZ',
  'TMPDIR',
  'TEMP',
  'TMP',
  'SystemRoot',
  'SystemDrive',
  'windir',
  'ComSpec',
  'PATHEXT',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'ProgramData',
  'ProgramFiles',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'OS',
  // Node, proxies and TLS.
  'NODE_ENV',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  // Read by the bundled pods (see pods/README.md).
  'OPENROUTER_API_KEY',
  'OPENROUTER_URL',
  'LLM_BASE_URL',
  'LLM_MODEL',
  'EMBEDDING_URL',
  'MCP_META_URL',
  'MCP_META_API_KEY',
  'AUTH_FREE_KEY',
  'TAVILY_API_KEY',
  'KURAI_URL',
  'SEARCH_QUALITY_THRESHOLD',
  'HEBBIAN_DB_PATH',
  'HEBBIAN_LLM_MODEL',
  'DATABASE_URL',
  'HTTPCLI_BIN',
  'PM_*',
];

/** Parses MCP_META_POD_ENV; undefined or blank keeps the default list. */
export function podEnvAllowlist(raw: string | undefined): readonly string[] {
  if (raw === undefined || raw.trim() === '') return DEFAULT_POD_ENV;
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');
}

function matches(name: string, pattern: string, caseInsensitive: boolean): boolean {
  const n = caseInsensitive ? name.toUpperCase() : name;
  const p = caseInsensitive ? pattern.toUpperCase() : pattern;
  if (p === '*') return true;
  if (p.endsWith('*')) return n.startsWith(p.slice(0, -1));
  return n === p;
}

/** The subset of `source` a pod may inherit. Windows variable names are matched case-insensitively. */
export function podBaseEnv(source: NodeJS.ProcessEnv = process.env, allowlist: readonly string[] = podEnvAllowlist(source.MCP_META_POD_ENV)): NodeJS.ProcessEnv {
  const caseInsensitive = process.platform === 'win32';
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (allowlist.some((p) => matches(name, p, caseInsensitive))) out[name] = value;
  }
  return out;
}
