import { z } from 'zod';
import { ERROR_CODES, type ErrorCode } from '@/answers/catalogue';
import type { AnyEndpoint, Resource } from '@/endpoints/endpoint';
import { errorsOf, statusOf } from '@/endpoints/endpoint';
import type { UnavailableAction } from '@/endpoints/unavailable';
import type { ApiOptions } from '@/options';

export type Json = Record<string, unknown>;

/** A resource with its endpoints, as the decorators left them on the controller. */
export interface DocumentedResource {
  resource: Resource;
  /** Where it lives: `/api/v2/payments`. */
  base: string;
  endpoints: { name: string; endpoint: AnyEndpoint }[];
  unavailable: UnavailableAction[];
}

export interface OpenApiDocument extends Json {
  openapi: string;
  info: Json;
  tags: { name: string; description: string }[];
  paths: Record<string, Record<string, Json>>;
  components: { schemas: Record<string, Json>; securitySchemes: Json };
}

const SECURITY_SCHEMES = {
  walletSession: { type: 'http', scheme: 'bearer', description: 'The token of `POST /api/v2/sessions`, signed in with a Stellar wallet.' },
  githubSession: { type: 'http', scheme: 'bearer', description: 'The token of `POST /api/v2/github-sessions`, signed in with GitHub.' },
  botKey: { type: 'http', scheme: 'bearer', description: 'The key the backend and the bot share (`BOT_API_KEY`).' },
};

/** The OpenAPI 3.1 contract, written from the same descriptions the endpoints run on. */
export function buildDocument(resources: DocumentedResource[], options: ApiOptions): OpenApiDocument {
  const document: OpenApiDocument = {
    openapi: '3.1.0',
    info: { title: options.title, version: '2', description: options.description },
    servers: [{ url: options.publicUrl }],
    tags: [],
    paths: {},
    components: { schemas: {}, securitySchemes: SECURITY_SCHEMES },
  };
  for (const { resource, base, endpoints, unavailable } of resources) {
    if (!document.tags.some((tag) => tag.name === resource.title)) document.tags.push({ name: resource.title, description: resource.description });
    for (const { name, endpoint } of endpoints) {
      const path = openApiPath(base, endpoint.path);
      document.paths[path] ??= {};
      document.paths[path][endpoint.method.toLowerCase()] = operation(document, resource, name, endpoint);
    }
    for (const action of unavailable) {
      const path = openApiPath(base, action.path);
      document.paths[path] ??= {};
      for (const verb of action.verbs) document.paths[path][verb.toLowerCase()] ??= refusedOperation(resource, action, path);
    }
  }
  return document;
}

/** `/api/v2/payments` + `/:id` → `/api/v2/payments/{id}`. */
export function openApiPath(base: string, path: string): string {
  return `${base}${path === '/' ? '' : path}`.replace(/:(\w+)/g, '{$1}');
}

function operation(document: OpenApiDocument, resource: Resource, name: string, endpoint: AnyEndpoint): Json {
  const { access, body, limit } = endpoint;
  const facts = [access.description, limit ? `At most ${limit.replace('/', ' calls per ')} from one address.` : ''].filter(Boolean);
  return {
    tags: [resource.title],
    operationId: `${resource.path.replace(/\W+/g, '_')}_${name}`,
    summary: endpoint.summary,
    description: `${endpoint.description}\n\n${facts.map((fact) => `- ${fact}`).join('\n')}`,
    ...(access.security ? { security: [{ [access.security]: [] }] } : { security: [] }),
    parameters: parameters(document, endpoint),
    ...(body ? { requestBody: { required: true, content: { 'application/json': { schema: schemaOf(document, body, 'input') } } } } : {}),
    responses: { ...success(document, endpoint), ...refusals(endpoint) },
  };
}

function parameters(document: OpenApiDocument, endpoint: AnyEndpoint): Json[] {
  const fields = (schema: z.ZodType | undefined, place: 'path' | 'query') => {
    if (!schema) return [];
    const { properties = {}, required = [] } = schemaOf(document, schema, 'input') as { properties?: Record<string, Json>; required?: string[] };
    return Object.entries(properties).map(([name, { description, example, ...rest }]) => ({
      name,
      in: place,
      required: place === 'path' || required.includes(name),
      description,
      ...(example === undefined ? {} : { example }),
      schema: rest,
    }));
  };
  const headers = (endpoint.headers ?? [])
    .filter((header) => header.in === 'request')
    .map(({ name, description }) => ({ name, in: 'header', required: false, description, schema: { type: 'string' } }));
  return [...fields(endpoint.params, 'path'), ...fields(endpoint.query, 'query'), ...headers];
}

function success(document: OpenApiDocument, endpoint: AnyEndpoint): Json {
  const status = statusOf(endpoint);
  const headers = Object.fromEntries(
    (endpoint.headers ?? []).filter((header) => header.in === 'answer').map(({ name, description }) => [name, { description, schema: { type: 'string' } }]),
  );
  if (endpoint.raw) {
    const { contentType, description, example } = endpoint.raw;
    return { [status]: { description, headers, content: { [contentType]: { schema: { type: 'string' }, ...(example === undefined ? {} : { example }) } } } };
  }
  const data = endpoint.answer ? schemaOf(document, endpoint.answer, 'output') : { type: 'null' };
  return { [status]: { description: endpoint.message, headers, content: { 'application/json': { schema: answerSchema(status, endpoint.success ?? 'ok', endpoint.message, data) } } } };
}

function answerSchema(status: number, code: string, message: string, data: Json): Json {
  return {
    type: 'object',
    required: ['status', 'message', 'code', 'data'],
    properties: {
      status: { type: 'integer', const: status, description: 'The HTTP status.' },
      message: { type: 'string', description: 'What happened, for whoever develops.', example: message },
      code: { type: 'string', const: code, description: 'For programs: decide and translate by it.' },
      data,
    },
  };
}

function refusals(endpoint: AnyEndpoint): Json {
  const byStatus = new Map<number, ErrorCode[]>();
  for (const code of errorsOf(endpoint)) byStatus.set(ERROR_CODES[code].status, [...(byStatus.get(ERROR_CODES[code].status) ?? []), code]);
  return Object.fromEntries([...byStatus].map(([status, codes]) => [status, refusal(status, codes)]));
}

function refusal(status: number, codes: ErrorCode[]): Json {
  const examples = codes.map((code) => {
    const data = code === 'invalid_input' ? { errors: [{ field: 'name', code: 'required', message: 'This field is required' }] } : null;
    return [code, { summary: ERROR_CODES[code].message, value: { status, message: ERROR_CODES[code].message, code, data } }];
  });
  return {
    description: codes.map((code) => `\`${code}\`: ${ERROR_CODES[code].message}.`).join('\n\n'),
    content: {
      'application/json': {
        schema: {
          type: 'object',
          required: ['status', 'message', 'code', 'data'],
          properties: {
            status: { type: 'integer', const: status, description: 'The HTTP status.' },
            message: { type: 'string', description: 'What happened, for whoever develops.', example: ERROR_CODES[codes[0]!].message },
            code: { type: 'string', enum: codes, description: 'Which refusal it is.' },
            data: { type: ['object', 'null'], description: 'What explains it. `errors` names each field that is not valid.' },
          },
        },
        examples: Object.fromEntries(examples),
      },
    },
  };
}

function refusedOperation(resource: Resource, { action, reason }: UnavailableAction, path: string): Json {
  const names = [...path.matchAll(/\{(\w+)\}/g)].map((match) => match[1]!);
  return {
    tags: [resource.title],
    operationId: `${resource.path.replace(/\W+/g, '_')}_${action}_unavailable`,
    summary: `Not available: ${action}`,
    description: reason,
    security: [],
    parameters: names.map((name) => ({ name, in: 'path', required: true, description: 'Any value: the answer is the same.', example: 'any', schema: { type: 'string' } })),
    responses: { 405: refusal(405, ['action_unavailable']) },
  };
}

/** JSON Schema of a Zod schema. What has an `id` goes once into the components and is pointed at from then on. */
function schemaOf(document: OpenApiDocument, schema: z.ZodType, io: 'input' | 'output'): Json {
  const { $schema: _, $defs = {}, ...rest } = z.toJSONSchema(schema, { io, unrepresentable: 'any', override: ({ jsonSchema }) => describeNullable(jsonSchema as Json) }) as Json & { $defs?: Record<string, Json> };
  for (const [id, definition] of Object.entries($defs)) document.components.schemas[id] ??= pointToComponents(definition);
  return pointToComponents(rest);
}

/** `x.nullable()` loses what `x` says of itself: Swagger shows the text of the field, not the one of its type. */
function describeNullable(schema: Json): void {
  const options = schema.anyOf as Json[] | undefined;
  if (!options || schema.description || !options.some((option) => option.type === 'null')) return;
  const documented = options.find((option) => option.description);
  if (!documented) return;
  schema.description = documented.description;
  if ('example' in documented) schema.example = documented.example;
}

function pointToComponents<T>(value: T): T {
  return JSON.parse(JSON.stringify(value).replaceAll('"#/$defs/', '"#/components/schemas/')) as T;
}
