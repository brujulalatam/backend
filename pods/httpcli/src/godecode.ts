/**
 * The parts of Go's encoding/json that the httpcli pod exposes to callers: struct decoding with case-insensitive keys,
 * `null` handling, and the exact "json: cannot unmarshal ..." messages that end up in "Invalid params" errors.
 */
export type JsonObject = Record<string, unknown>;

export type FieldType = 'string' | 'bool' | 'int' | 'map' | 'any' | 'raw';

export interface StructSpec {
  /** Go type name, e.g. HttpGetParams. */
  name: string;
  /** JSON field name -> Go type. */
  fields: Record<string, FieldType>;
}

export function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Case folding used by Go to match a JSON key to a struct field. */
export function foldKey(key: string): string {
  return key.replace(/\u017f/g, 's').replace(/\u212a/g, 'k').toLowerCase();
}

function jsonKind(value: unknown): string {
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'boolean') return 'bool';
  if (typeof value === 'number') return 'number';
  if (typeof value === 'string') return 'string';
  return 'object';
}

const GO_TYPES: Record<FieldType, string> = {
  string: 'string',
  bool: 'bool',
  int: 'int',
  map: 'map[string]string',
  any: 'interface {}',
  raw: 'json.RawMessage',
};

function isGoInt(value: number): boolean {
  return Number.isInteger(value) && Math.abs(value) <= 2 ** 63;
}

export interface DecodeResult {
  values: JsonObject;
  /** First decoding error, formatted like Go's error string; null when Unmarshal would succeed. */
  error: string | null;
}

function findField(spec: StructSpec, key: string): string | undefined {
  if (Object.hasOwn(spec.fields, key)) return key;
  const folded = foldKey(key);
  return Object.keys(spec.fields).find((field) => foldKey(field) === folded);
}

/** json.Unmarshal(raw, &spec) where `raw` is an already parsed JSON value. */
export function decodeStruct(raw: unknown, spec: StructSpec): DecodeResult {
  const values: JsonObject = {};
  if (raw === null) return { values, error: null };
  if (!isObject(raw)) {
    return { values, error: `json: cannot unmarshal ${jsonKind(raw)} into Go value of type main.${spec.name}` };
  }

  let error: string | null = null;
  const fail = (value: string, field: string, goType: string): void => {
    error ??= `json: cannot unmarshal ${value} into Go struct field ${spec.name}.${field} of type ${goType}`;
  };

  for (const [key, value] of Object.entries(raw)) {
    const field = findField(spec, key);
    if (field === undefined) continue;
    const type = spec.fields[field];
    switch (type) {
      case 'any':
      case 'raw':
        values[field] = value;
        break;
      case 'string':
        if (value === null) break;
        if (typeof value === 'string') values[field] = value;
        else fail(jsonKind(value), field, GO_TYPES.string);
        break;
      case 'bool':
        if (value === null) break;
        if (typeof value === 'boolean') values[field] = value;
        else fail(jsonKind(value), field, GO_TYPES.bool);
        break;
      case 'int':
        if (value === null) break;
        if (typeof value === 'number') {
          if (isGoInt(value)) values[field] = value;
          else fail(`number ${String(value)}`, field, GO_TYPES.int);
        } else {
          fail(jsonKind(value), field, GO_TYPES.int);
        }
        break;
      case 'map': {
        if (value === null) {
          values[field] = null;
          break;
        }
        if (!isObject(value)) {
          fail(jsonKind(value), field, GO_TYPES.map);
          break;
        }
        const target = isObject(values[field]) ? (values[field] as Record<string, string>) : {};
        for (const [entryKey, entryValue] of Object.entries(value)) {
          if (typeof entryValue === 'string') target[entryKey] = entryValue;
          else if (entryValue === null) target[entryKey] = '';
          else {
            target[entryKey] = '';
            fail(jsonKind(entryValue), field, GO_TYPES.string);
          }
        }
        values[field] = target;
        break;
      }
    }
  }
  return { values, error };
}

/** JSON encoding as Go's json.Marshal writes it (HTML characters and line separators escaped). */
export function goJson(value: unknown): string {
  return JSON.stringify(value).replace(
    /[<>&\u2028\u2029]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}
