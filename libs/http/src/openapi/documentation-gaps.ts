import type { Json, OpenApiDocument } from '@/openapi/document';

/** Types that say everything on their own: an example would only repeat them. */
const SELF_EXPLAINED = new Set(['boolean', 'null']);

/** What somebody reading the documentation would miss. The tests keep this list empty. */
export function documentationGaps(document: OpenApiDocument): string[] {
  const gaps: string[] = [];
  const need = (condition: unknown, what: string) => {
    if (!condition) gaps.push(what);
  };
  for (const [path, methods] of Object.entries(document.paths)) {
    for (const [method, operation] of Object.entries(methods)) {
      const at = `${method.toUpperCase()} ${path}`;
      need(operation.summary, `${at}: summary`);
      need(String(operation.description ?? '').length >= 20, `${at}: description`);
      for (const parameter of (operation.parameters ?? []) as Json[]) need(parameter.description, `${at}: description of ${String(parameter.name)}`);
      const body = (operation.requestBody as { content: Record<string, { schema: Json }> } | undefined)?.content['application/json']?.schema;
      if (body) walk(body, `${at} body`, gaps);
      for (const [status, response] of Object.entries(operation.responses as Record<string, { content?: Record<string, { schema: Json }> }>)) {
        const schema = response.content?.['application/json']?.schema as { properties?: { data?: Json } } | undefined;
        if (Number(status) < 300 && schema?.properties?.data) walk(schema.properties.data, `${at} answer`, gaps);
      }
    }
  }
  for (const [name, schema] of Object.entries(document.components.schemas)) walk(schema, name, gaps);
  return [...new Set(gaps)];
}

function walk(schema: Json, at: string, gaps: string[]): void {
  for (const [name, property] of Object.entries((schema.properties ?? {}) as Record<string, Json>)) {
    const place = `${at}.${name}`;
    if (!described(property)) gaps.push(`${place}: description`);
    if (!hasExample(property)) gaps.push(`${place}: example`);
    walk(property, place, gaps);
  }
  for (const key of ['items', 'additionalProperties'] as const) {
    const inner = schema[key];
    if (inner && typeof inner === 'object') walk(inner as Json, `${at}[]`, gaps);
  }
  for (const key of ['anyOf', 'oneOf', 'allOf'] as const) for (const option of (schema[key] ?? []) as Json[]) walk(option, at, gaps);
}

function described(schema: Json): boolean {
  return Boolean(schema.description ?? schema.$ref ?? ((schema.anyOf ?? schema.allOf) as Json[] | undefined)?.some((option) => option.$ref));
}

/** An example, or something that already shows what goes there: fixed values, an inner object, a pointer to a component. */
function hasExample(schema: Json): boolean {
  if ('example' in schema || 'examples' in schema || 'const' in schema || 'enum' in schema || 'default' in schema) return true;
  if (schema.$ref || schema.properties || schema.type === 'object' || schema.type === undefined) return true;
  if (SELF_EXPLAINED.has(String(schema.type))) return true;
  if (schema.type === 'array') return hasExample((schema.items ?? {}) as Json);
  return false;
}
