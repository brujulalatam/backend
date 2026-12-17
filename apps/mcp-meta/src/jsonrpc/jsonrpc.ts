import { goField } from '@/common/go-json';

// Standard JSON-RPC 2.0 error codes.
export const CodeParseError = -32700;
export const CodeInvalidRequest = -32600;
export const CodeMethodNotFound = -32601;
export const CodeInvalidParams = -32602;
export const CodeInternalError = -32603;

// Application-specific error codes (-32000 to -32099).
export const CodePodError = -32000;
export const CodePodTimeout = -32001;
export const CodePodCrashed = -32002;
export const CodePodSpawnFailed = -32003;
export const CodeCircularCall = -32004;
export const CodeContractMismatch = -32005;
export const CodeCircuitOpen = -32006;

/** A JSON-RPC id: integer, string or null (an absent id is null). */
export type JsonRpcId = number | string | null;

export interface Request {
  jsonrpc: string;
  id: JsonRpcId;
  method: string;
  params?: unknown;
}

export interface ErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface Response {
  jsonrpc: string;
  id: JsonRpcId;
  result?: unknown;
  error?: ErrorObject;
}

export interface ContractExpectation {
  id?: string;
  version?: string;
  schema_hash?: string;
}

/** The Go *jsonrpc.Error, usable as a thrown error. */
export class JsonRpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = 'JsonRpcError';
  }

  toJSON(): ErrorObject {
    const out: ErrorObject = { code: this.code, message: this.message };
    if (this.data !== undefined) out.data = this.data;
    return out;
  }
}

export function isJsonRpcError(err: unknown): err is JsonRpcError {
  return err instanceof JsonRpcError;
}

export function newError(code: number, message: string): JsonRpcError {
  return new JsonRpcError(code, message);
}

export function newErrorWithData(code: number, message: string, data: unknown): JsonRpcError {
  return new JsonRpcError(code, message, data);
}

/**
 * Mirrors ID.UnmarshalJSON: null/absent → null, string → string, number → int64 (truncated); anything else is an
 * error "invalid ID type: <json>".
 */
export function parseId(value: unknown): JsonRpcId {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  throw new Error(`invalid ID type: ${JSON.stringify(value)}`);
}

export function idEqual(a: JsonRpcId, b: JsonRpcId): boolean {
  if (a === null && b === null) return true;
  if (typeof a === 'number' && typeof b === 'number') return a === b;
  if (typeof a === 'string' && typeof b === 'string') return a === b;
  return false;
}

export function newRequest(id: JsonRpcId, method: string, params?: unknown): Request {
  const req: Request = { jsonrpc: '2.0', id, method };
  if (params !== undefined && params !== null) req.params = params;
  return req;
}

export function newResponse(id: JsonRpcId, result?: unknown): Response {
  const resp: Response = { jsonrpc: '2.0', id };
  if (result !== undefined && result !== null) resp.result = result;
  return resp;
}

export function newErrorResponse(id: JsonRpcId, code: number, message: string): Response {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

/** Serializes a response in Go field order (jsonrpc, id, result, error), omitting empty fields. */
export function responseToJSON(resp: Response): Record<string, unknown> {
  const out: Record<string, unknown> = { jsonrpc: resp.jsonrpc, id: resp.id };
  if (resp.result !== undefined) out.result = resp.result;
  if (resp.error) {
    const e: Record<string, unknown> = { code: resp.error.code, message: resp.error.message };
    if (resp.error.data !== undefined) e.data = resp.error.data;
    out.error = e;
  }
  return out;
}

/**
 * Parses a request object the way json.Unmarshal into jsonrpc.Request does: wrong field types are errors, unknown
 * fields are ignored.
 */
export function parseRequest(raw: unknown): Request {
  if (raw === null) return { jsonrpc: '', id: null, method: '' };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('json: cannot unmarshal ' + jsonKind(raw) + ' into Go value of type jsonrpc.Request');
  }
  const obj = raw as Record<string, unknown>;
  const jsonrpc = goField(obj, 'jsonrpc') ?? '';
  const method = goField(obj, 'method') ?? '';
  if (typeof jsonrpc !== 'string') throw fieldError('jsonrpc', jsonrpc, 'string');
  if (typeof method !== 'string') throw fieldError('method', method, 'string');
  const req: Request = { jsonrpc, id: parseId(goField(obj, 'id')), method };
  // A JSON null is kept: json.RawMessage receives the literal "null", which differs from an absent field.
  const params = goField(obj, 'params');
  if (params !== undefined) req.params = params;
  return req;
}

function fieldError(field: string, value: unknown, goType: string): Error {
  return new Error(`json: cannot unmarshal ${jsonKind(value)} into Go struct field Request.${field} of type ${goType}`);
}

export function jsonKind(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'object') return 'object';
  if (typeof value === 'boolean') return 'bool';
  return typeof value;
}
