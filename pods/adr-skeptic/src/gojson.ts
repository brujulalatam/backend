/**
 * Helpers that reproduce what the original Go pod observed through encoding/json: struct fields match object keys
 * case-insensitively, `null` leaves scalar fields untouched, a type mismatch fails the whole Unmarshal, and the
 * encoder escapes HTML characters.
 */
export type JsonObject = Record<string, unknown>;

export function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Case folding used by Go to match a JSON key to a struct field. */
export function foldKey(key: string): string {
  return key.replace(/\u017f/g, 's').replace(/\u212a/g, 'k').toLowerCase();
}

/** Every value whose key matches the (lowercase) struct field name, in document order. */
export function fieldValues(object: JsonObject, field: string): unknown[] {
  const values: unknown[] = [];
  for (const [key, value] of Object.entries(object)) {
    if (key === field || foldKey(key) === field) values.push(value);
  }
  return values;
}

export function isGoInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && Math.abs(value) <= 2 ** 63;
}

/** Decodes a Go `string` struct field; `ok` is false on a type mismatch. */
export function stringField(object: JsonObject, field: string): { value: string; ok: boolean } {
  let value = '';
  let ok = true;
  for (const candidate of fieldValues(object, field)) {
    if (candidate === null) continue;
    if (typeof candidate === 'string') value = candidate;
    else ok = false;
  }
  return { value, ok };
}

/** Decodes a Go `int` struct field; `ok` is false on a type mismatch. */
export function intField(object: JsonObject, field: string): { value: number; ok: boolean } {
  let value = 0;
  let ok = true;
  for (const candidate of fieldValues(object, field)) {
    if (candidate === null) continue;
    if (isGoInt(candidate)) value = candidate;
    else ok = false;
  }
  return { value, ok };
}

/** Applies every matching key to a Go `string` field in order: strings replace it, anything else leaves it. */
export function applyString(current: string, object: JsonObject, field: string): string {
  let value = current;
  for (const candidate of fieldValues(object, field)) {
    if (typeof candidate === 'string') value = candidate;
  }
  return value;
}

/** Applies every matching key to a Go `int` field in order: integers replace it, anything else leaves it. */
export function applyInt(current: number, object: JsonObject, field: string): number {
  let value = current;
  for (const candidate of fieldValues(object, field)) {
    if (isGoInt(candidate)) value = candidate;
  }
  return value;
}

export interface PodRequest {
  id: number;
  method: string;
  params: unknown;
}

/**
 * Decodes one line into the Go `Request{JSONRPC string; ID int64; Method string; Params json.RawMessage}`.
 * Returns null when Go's json.Unmarshal would fail (the original pod skips such lines).
 */
export function decodeRequest(line: string): PodRequest | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (value === null) return { id: 0, method: '', params: undefined };
  if (!isObject(value)) return null;
  const jsonrpc = stringField(value, 'jsonrpc');
  const id = intField(value, 'id');
  const method = stringField(value, 'method');
  if (!jsonrpc.ok || !id.ok || !method.ok) return null;
  const params = fieldValues(value, 'params');
  return { id: id.value, method: method.value, params: params.length > 0 ? params[params.length - 1] : undefined };
}

/** `json.Unmarshal(params, &map[string]any)` with the error ignored: anything but an object yields an empty map. */
export function paramsMap(params: unknown): JsonObject {
  return isObject(params) ? params : {};
}

/** `value.(string)` with the ok flag ignored. */
export function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** JSON encoding as Go's encoder writes it (HTML characters and line separators escaped). */
export function goJson(value: unknown): string {
  return JSON.stringify(value).replace(
    /[<>&\u2028\u2029]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}
