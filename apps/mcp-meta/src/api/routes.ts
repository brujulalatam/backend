/** The Go ServeMux patterns, used to answer 405 with an Allow header and 404 otherwise. */
export const ROUTES: readonly (readonly [string, string])[] = [
  ['GET', '/health'],
  ['GET', '/ready'],
  ['GET', '/v1/tools'],
  ['POST', '/v1/tools'],
  ['GET', '/v1/tools/{namespace}/{name}'],
  ['GET', '/v1/tools/{namespace}/{name}/versions'],
  ['POST', '/v1/execute'],
  ['POST', '/v1/tools/{namespace}/{name}/call'],
  ['GET', '/v1/mcp'],
  ['POST', '/v1/mcp'],
  ['GET', '/v1/admin/pools'],
  ['GET', '/metrics'],
  ['GET', '/.well-known/agent-card.json'],
  ['POST', '/a2a'],
  ['GET', '/v1/tasks'],
  ['GET', '/v1/cost/{contextID}'],
  ['POST', '/a2a/stream'],
  ['POST', '/v1/marketplace/deploy'],
  ['GET', '/v1/marketplace/agents'],
  ['GET', '/v1/marketplace/agents/{name}'],
  ['DELETE', '/v1/marketplace/agents/{name}'],
  ['OPTIONS', '/v1/tools'],
  ['OPTIONS', '/v1/tools/{namespace}/{name}'],
  ['OPTIONS', '/v1/tools/{namespace}/{name}/versions'],
  ['OPTIONS', '/v1/tools/{namespace}/{name}/call'],
  ['OPTIONS', '/v1/execute'],
  ['OPTIONS', '/v1/mcp'],
  ['OPTIONS', '/v1/admin/pools'],
];

function patternMatches(pattern: string, path: string): boolean {
  const ps = pattern.split('/');
  const xs = path.split('/');
  if (ps.length !== xs.length) return false;
  return ps.every((p, i) => (p.startsWith('{') && p.endsWith('}') ? xs[i] !== '' : p === xs[i]));
}

/** Methods registered for a path, sorted, with HEAD implied by GET (Go 1.22 mux). */
export function allowedMethods(path: string): string[] {
  const methods = new Set<string>();
  for (const [method, pattern] of ROUTES) {
    if (!patternMatches(pattern, path)) continue;
    methods.add(method);
    if (method === 'GET') methods.add('HEAD');
  }
  return [...methods].sort();
}

/** Go's path.Clean as the mux applies it (keeps a trailing slash). */
export function cleanPath(p: string): string {
  if (p === '') return '/';
  const rooted = p.startsWith('/') ? p : '/' + p;
  const out: string[] = [];
  for (const seg of rooted.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') out.pop();
    else out.push(seg);
  }
  let cleaned = '/' + out.join('/');
  if (rooted.endsWith('/') && cleaned !== '/') cleaned += '/';
  return cleaned;
}
