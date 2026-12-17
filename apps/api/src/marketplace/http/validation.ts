import { RequestValidationError, type ValidationIssue } from '@/marketplace/http/errors';

/**
 * Request-body validation equivalent to the Pydantic v2 models of the
 * original service (lax mode), producing FastAPI's 422 error items.
 *
 * Only the field types those models used are supported: `str`, `float`,
 * `int`, `bool`, `list[str]`, `list` and `dict`, each optionally nullable
 * (`str | None`) and optionally defaulted.
 */
export type FieldType = 'str' | 'float' | 'int' | 'bool' | 'list[str]' | 'list' | 'dict';

export interface FieldSpec {
  type: FieldType;
  /** `X | None`: an explicit null is accepted. */
  nullable?: boolean;
  /** Present when the field has a default; absent means required. */
  default?: unknown;
}

export type Schema = Record<string, FieldSpec>;

type TypeOf<T extends FieldType> = T extends 'str'
  ? string
  : T extends 'float' | 'int'
    ? number
    : T extends 'bool'
      ? boolean
      : T extends 'list[str]'
        ? string[]
        : T extends 'list'
          ? unknown[]
          : Record<string, unknown>;

export type BodyOf<S extends Schema> = {
  [K in keyof S]: S[K] extends { nullable: true } ? TypeOf<S[K]['type']> | null : TypeOf<S[K]['type']>;
};

const INT_RE = /^\s*[+-]?\d+(_\d+)*\s*$/;
const FLOAT_RE = /^\s*[+-]?((\d+(_\d+)*)?\.?\d+(_\d+)*([eE][+-]?\d+)?|(\d+(_\d+)*)\.|inf|infinity|nan)\s*$/i;

function coerce(spec: FieldSpec, value: unknown, loc: (string | number)[], issues: ValidationIssue[]): unknown {
  if (value === null && spec.nullable) return null;
  switch (spec.type) {
    case 'str':
      if (typeof value === 'string') return value;
      issues.push({ type: 'string_type', loc, msg: 'Input should be a valid string', input: value });
      return undefined;
    case 'float':
      if (typeof value === 'number') return value;
      if (typeof value === 'boolean') return value ? 1 : 0;
      if (typeof value === 'string') {
        if (FLOAT_RE.test(value)) return Number(value.trim().replace(/_/g, ''));
        issues.push({
          type: 'float_parsing',
          loc,
          msg: 'Input should be a valid number, unable to parse string as a number',
          input: value,
        });
        return undefined;
      }
      issues.push({ type: 'float_type', loc, msg: 'Input should be a valid number', input: value });
      return undefined;
    case 'int':
      if (typeof value === 'number') {
        if (Number.isInteger(value)) return value;
        issues.push({
          type: 'int_from_float',
          loc,
          msg: 'Input should be a valid integer, got a number with a fractional part',
          input: value,
        });
        return undefined;
      }
      if (typeof value === 'boolean') return value ? 1 : 0;
      if (typeof value === 'string') {
        if (INT_RE.test(value)) return Number.parseInt(value.trim().replace(/_/g, ''), 10);
        issues.push({
          type: 'int_parsing',
          loc,
          msg: 'Input should be a valid integer, unable to parse string as an integer',
          input: value,
        });
        return undefined;
      }
      issues.push({ type: 'int_type', loc, msg: 'Input should be a valid integer', input: value });
      return undefined;
    case 'bool':
      if (typeof value === 'boolean') return value;
      if (value === 0 || value === 1) return value === 1;
      if (typeof value === 'string') {
        const text = value.trim().toLowerCase();
        if (['0', 'off', 'f', 'false', 'n', 'no'].includes(text)) return false;
        if (['1', 'on', 't', 'true', 'y', 'yes'].includes(text)) return true;
        issues.push({
          type: 'bool_parsing',
          loc,
          msg: 'Input should be a valid boolean, unable to interpret input',
          input: value,
        });
        return undefined;
      }
      issues.push({ type: 'bool_type', loc, msg: 'Input should be a valid boolean', input: value });
      return undefined;
    case 'list[str]': {
      if (!Array.isArray(value)) {
        issues.push({ type: 'list_type', loc, msg: 'Input should be a valid list', input: value });
        return undefined;
      }
      const out: string[] = [];
      value.forEach((item, index) => {
        if (typeof item === 'string') out.push(item);
        else issues.push({ type: 'string_type', loc: [...loc, index], msg: 'Input should be a valid string', input: item });
      });
      return out;
    }
    case 'list':
      if (Array.isArray(value)) return value;
      issues.push({ type: 'list_type', loc, msg: 'Input should be a valid list', input: value });
      return undefined;
    case 'dict':
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
      issues.push({ type: 'dict_type', loc, msg: 'Input should be a valid dictionary', input: value });
      return undefined;
  }
}

/**
 * Validate a JSON body against `schema`. Unknown keys are ignored, as in a
 * default Pydantic model. Throws `RequestValidationError` (422).
 */
export function validateBody<S extends Schema>(schema: S, body: unknown): BodyOf<S> {
  if (body === undefined || body === null) {
    throw new RequestValidationError([{ type: 'missing', loc: ['body'], msg: 'Field required', input: null }]);
  }
  if (typeof body !== 'object' || Array.isArray(body)) {
    throw new RequestValidationError([
      {
        type: 'model_attributes_type',
        loc: ['body'],
        msg: 'Input should be a valid dictionary or object to extract fields from',
        input: body,
      },
    ]);
  }
  const record = body as Record<string, unknown>;
  const issues: ValidationIssue[] = [];
  const out: Record<string, unknown> = {};
  for (const [name, spec] of Object.entries(schema)) {
    if (!(name in record)) {
      if ('default' in spec) out[name] = spec.default;
      else issues.push({ type: 'missing', loc: ['body', name], msg: 'Field required', input: record });
      continue;
    }
    out[name] = coerce(spec, record[name], ['body', name], issues);
  }
  if (issues.length) throw new RequestValidationError(issues);
  return out as BodyOf<S>;
}

/** Query parameter `int` with a default, as FastAPI parses `limit: int = 25`. */
export function queryInt(value: unknown, name: string, fallback: number): number {
  if (value === undefined) return fallback;
  const text = Array.isArray(value) ? String(value[value.length - 1]) : String(value);
  if (INT_RE.test(text)) return Number.parseInt(text.trim().replace(/_/g, ''), 10);
  throw new RequestValidationError([
    {
      type: 'int_parsing',
      loc: ['query', name],
      msg: 'Input should be a valid integer, unable to parse string as an integer',
      input: text,
    },
  ]);
}

/** Query parameter `bool` with a default, as FastAPI parses `include_test: bool = False`. */
export function queryBool(value: unknown, name: string, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  const text = (Array.isArray(value) ? String(value[value.length - 1]) : String(value)).trim().toLowerCase();
  if (['0', 'off', 'f', 'false', 'n', 'no'].includes(text)) return false;
  if (['1', 'on', 't', 'true', 'y', 'yes'].includes(text)) return true;
  throw new RequestValidationError([
    {
      type: 'bool_parsing',
      loc: ['query', name],
      msg: 'Input should be a valid boolean, unable to interpret input',
      input: text,
    },
  ]);
}

/** A required query parameter of type `str`. */
export function queryStr(value: unknown, name: string): string {
  if (value === undefined) {
    throw new RequestValidationError([{ type: 'missing', loc: ['query', name], msg: 'Field required', input: null }]);
  }
  return Array.isArray(value) ? String(value[value.length - 1]) : String(value);
}
