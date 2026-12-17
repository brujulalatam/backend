import { describe, expect, it } from 'vitest';
import {
  CodeCircularCall,
  CodeContractMismatch,
  CodeInternalError,
  CodeInvalidParams,
  CodeInvalidRequest,
  CodeMethodNotFound,
  CodeParseError,
  CodePodCrashed,
  CodePodError,
  CodePodSpawnFailed,
  CodePodTimeout,
  JsonRpcError,
  idEqual,
  newError,
  newErrorResponse,
  newErrorWithData,
  newRequest,
  newResponse,
  parseId,
  parseRequest,
  responseToJSON,
  type ContractExpectation,
  type JsonRpcId,
} from '@/jsonrpc/jsonrpc';

// Go: internal/jsonrpc/jsonrpc_test.go. The Go ID struct maps to JsonRpcId (number | string | null).
describe('jsonrpc ID', () => {
  it('NewIntID', () => {
    const id: JsonRpcId = 42;
    expect(typeof id).toBe('number');
    expect(id).toBe(42);
  });

  it('NewStringID', () => {
    const id: JsonRpcId = 'abc-123';
    expect(typeof id).toBe('string');
    expect(id).toBe('abc-123');
  });

  it('NullID and zero value are null', () => {
    expect(parseId(undefined)).toBeNull();
    expect(parseId(null)).toBeNull();
  });

  it.each<[string, JsonRpcId, JsonRpcId, boolean]>([
    ['null == null', null, null, true],
    ['int == int same', 1, 1, true],
    ['int == int diff', 1, 2, false],
    ['string == string same', 'a', 'a', true],
    ['string == string diff', 'a', 'b', false],
    ['int != string', 1, '1', false],
    ['int != null', 1, null, false],
    ['string != null', 'a', null, false],
  ])('Equal: %s', (_name, a, b, equal) => {
    expect(idEqual(a, b)).toBe(equal);
  });

  it.each<[string, JsonRpcId, string]>([
    ['null', null, 'null'],
    ['int', 42, '42'],
    ['string', 'test', '"test"'],
  ])('MarshalJSON: %s', (_name, id, want) => {
    expect(JSON.stringify(id)).toBe(want);
  });

  it.each<[string, string, JsonRpcId | 'error']>([
    ['null', 'null', null],
    ['int', '42', 42],
    ['string', '"test"', 'test'],
    ['float becomes int', '3.14', 3],
    ['invalid', '[1,2,3]', 'error'],
  ])('UnmarshalJSON: %s', (_name, json, want) => {
    if (want === 'error') {
      expect(() => parseId(JSON.parse(json))).toThrow(/invalid ID type/);
      return;
    }
    expect(parseId(JSON.parse(json))).toBe(want);
  });
});

describe('jsonrpc errors', () => {
  it('Error() returns the message', () => {
    const e = new JsonRpcError(CodeInvalidRequest, 'test error');
    expect(e.message).toBe('test error');
  });

  it('NewError has no data', () => {
    const e = newError(CodeMethodNotFound, 'method not found');
    expect(e.code).toBe(CodeMethodNotFound);
    expect(e.message).toBe('method not found');
    expect(e.data).toBeUndefined();
    expect(JSON.stringify(e)).toBe('{"code":-32601,"message":"method not found"}');
  });

  it('NewErrorWithData keeps the data', () => {
    const e = newErrorWithData(CodeInternalError, 'internal error', { detail: 'more info' });
    expect(e.code).toBe(CodeInternalError);
    expect(e.message).toBe('internal error');
    expect(JSON.stringify(e.data)).toBe('{"detail":"more info"}');
  });

  it('error codes are in their ranges', () => {
    for (const code of [CodeParseError, CodeInvalidRequest, CodeMethodNotFound, CodeInvalidParams, CodeInternalError]) {
      expect(code).toBeLessThanOrEqual(-32600);
      expect(code).toBeGreaterThanOrEqual(-32700);
    }
    for (const code of [CodePodError, CodePodTimeout, CodePodCrashed, CodePodSpawnFailed, CodeCircularCall, CodeContractMismatch]) {
      expect(code).toBeGreaterThanOrEqual(-32099);
      expect(code).toBeLessThanOrEqual(-32000);
    }
  });
});

describe('jsonrpc requests and responses', () => {
  it.each<[string, JsonRpcId, string, unknown]>([
    ['with params', 1, 'test.method', { key: 'value' }],
    ['nil params', 'abc', 'test.method', undefined],
    ['null id', null, 'notification', undefined],
  ])('NewRequest: %s', (_name, id, method, params) => {
    const req = newRequest(id, method, params);
    expect(req.jsonrpc).toBe('2.0');
    expect(idEqual(req.id, id)).toBe(true);
    expect(req.method).toBe(method);
  });

  it('NewRequest serialization round-trips', () => {
    const req = newRequest(1, 'test', { x: 42 });
    const parsed = parseRequest(JSON.parse(JSON.stringify(req)));
    expect(parsed.jsonrpc).toBe('2.0');
    expect(parsed.id).toBe(1);
    expect(parsed.method).toBe('test');
    expect(parsed.params).toEqual({ x: 42 });
  });

  it.each<[string, JsonRpcId, unknown]>([
    ['with result', 1, { success: true }],
    ['nil result', 2, undefined],
  ])('NewResponse: %s', (_name, id, result) => {
    const resp = newResponse(id, result);
    expect(resp.jsonrpc).toBe('2.0');
    expect(idEqual(resp.id, id)).toBe(true);
    expect(resp.error).toBeUndefined();
  });

  it('NewErrorResponse', () => {
    const resp = newErrorResponse(1, CodeInvalidParams, 'invalid params');
    expect(resp.jsonrpc).toBe('2.0');
    expect(idEqual(resp.id, 1)).toBe(true);
    expect(resp.result).toBeUndefined();
    expect(resp.error).toEqual({ code: CodeInvalidParams, message: 'invalid params' });
  });

  it('response serialization', () => {
    const success = JSON.parse(JSON.stringify(responseToJSON(newResponse(1, { data: 'test' }))));
    expect(success.error).toBeUndefined();
    expect(success.result).toEqual({ data: 'test' });
    const failure = JSON.parse(JSON.stringify(responseToJSON(newErrorResponse(2, CodeMethodNotFound, 'not found'))));
    expect(failure.error.code).toBe(CodeMethodNotFound);
    expect(Object.keys(failure)).toEqual(['jsonrpc', 'id', 'error']);
  });

  it('ContractExpectation round-trips with Go json tags', () => {
    const ce: ContractExpectation = { id: 'test-contract', version: '1.0', schema_hash: 'sha256:abc123' };
    const data = JSON.stringify(ce);
    expect(data).toBe('{"id":"test-contract","version":"1.0","schema_hash":"sha256:abc123"}');
    expect(JSON.parse(data)).toEqual(ce);
  });

  it('params are omitted when nil', () => {
    const req = newRequest(1, 'test', undefined);
    expect('params' in JSON.parse(JSON.stringify(req))).toBe(false);
  });
});

describe('parseRequest (json.Unmarshal into jsonrpc.Request)', () => {
  it('matches field names case-insensitively, like encoding/json', () => {
    const req = parseRequest({ JSONRPC: '2.0', ID: 7, Method: 'ping' });
    expect(req).toEqual({ jsonrpc: '2.0', id: 7, method: 'ping' });
  });

  it('keeps a null params (json.RawMessage receives "null")', () => {
    expect(parseRequest({ jsonrpc: '2.0', id: 1, method: 'x', params: null }).params).toBeNull();
    expect('params' in parseRequest({ jsonrpc: '2.0', id: 1, method: 'x' })).toBe(false);
  });

  it('decodes a JSON null into the zero request', () => {
    expect(parseRequest(null)).toEqual({ jsonrpc: '', id: null, method: '' });
  });

  it('rejects wrong types with Go messages', () => {
    expect(() => parseRequest([1])).toThrow('json: cannot unmarshal array into Go value of type jsonrpc.Request');
    expect(() => parseRequest({ method: 5 })).toThrow('json: cannot unmarshal number into Go struct field Request.method of type string');
  });
});
