import type { ExecFn } from '@/exec';
import { decodeStruct, type JsonObject, type StructSpec } from '@/godecode';
import { isInternalURL } from '@/urlcheck';

export const CodeParseError = -32700;
export const CodeInvalidRequest = -32600;
export const CodeMethodNotFound = -32601;
export const CodeInvalidParams = -32602;
export const CodeInternalError = -32603;
export const CodePodError = -32000;

export interface RpcError {
  code: number;
  message: string;
}

export interface RpcResponse {
  jsonrpc: '2.0';
  id: unknown;
  result?: unknown;
  error?: RpcError;
}

export interface PodRequest {
  id: unknown;
  method: string;
  /** Raw params; undefined when the request had no "params" key. */
  params: unknown;
}

export interface HttpcliContext {
  /** Path of the httpcli binary, '' when it was not found. */
  httpcliPath: string;
  exec: ExecFn;
}

export interface Outcome {
  response: RpcResponse;
  /** True after `shutdown`: the pod exits once the answer is written. */
  exit?: boolean;
}

const REQUEST_SPEC: StructSpec = {
  name: 'Request',
  fields: { jsonrpc: 'string', id: 'any', method: 'string', params: 'raw' },
};

const HTTP_GET_SPEC: StructSpec = {
  name: 'HttpGetParams',
  fields: { url: 'string', headers: 'map', allow_internal: 'bool', timeout: 'int' },
};

const HTTP_POST_SPEC: StructSpec = {
  name: 'HttpPostParams',
  fields: { url: 'string', body: 'string', content_type: 'string', headers: 'map', allow_internal: 'bool', timeout: 'int' },
};

const EXECUTE_HTTP_FILE_SPEC: StructSpec = {
  name: 'ExecuteHttpFileParams',
  fields: { file_path: 'string', variables: 'map', request_name: 'string' },
};

const BENCHMARK_SPEC: StructSpec = {
  name: 'BenchmarkParams',
  fields: { url: 'string', requests: 'int', concurrency: 'int' },
};

const TEST_MCP_SERVER_SPEC: StructSpec = {
  name: 'TestMcpServerParams',
  fields: { test_file: 'string', transport: 'string', server_url: 'string', server_command: 'string' },
};

/** Decodes one line into the Go Request; `error` carries the json.Unmarshal error text. */
export function decodeLine(line: string): { request: PodRequest } | { error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
  const { values, error } = decodeStruct(parsed, REQUEST_SPEC);
  if (error) return { error };
  return {
    request: {
      id: values.id ?? null,
      method: typeof values.method === 'string' ? values.method : '',
      params: values.params,
    },
  };
}

function success(id: unknown, result: unknown): Outcome {
  return { response: { jsonrpc: '2.0', id, result } };
}

function failure(id: unknown, code: number, message: string): Outcome {
  return { response: { jsonrpc: '2.0', id, error: { code, message } } };
}

function decodeParams(request: PodRequest, spec: StructSpec): { values: JsonObject; error: string | null } {
  if (request.params === undefined) return { values: {}, error: null };
  return decodeStruct(request.params, spec);
}

function str(values: JsonObject, field: string): string {
  return typeof values[field] === 'string' ? (values[field] as string) : '';
}

function int(values: JsonObject, field: string): number {
  return typeof values[field] === 'number' ? (values[field] as number) : 0;
}

function entries(values: JsonObject, field: string): Array<[string, string]> {
  const map = values[field];
  return map && typeof map === 'object' ? Object.entries(map as Record<string, string>) : [];
}

async function runHttpcli(
  id: unknown,
  context: HttpcliContext,
  args: string[],
  outputKey: 'response' | 'output',
): Promise<Outcome> {
  try {
    const run = await context.exec(context.httpcliPath, args);
    return success(
      id,
      outputKey === 'response'
        ? { exit_code: run.exitCode, response: run.stdout, stderr: run.stderr }
        : { exit_code: run.exitCode, output: run.stdout, stderr: run.stderr },
    );
  } catch (error) {
    return failure(id, CodePodError, error instanceof Error ? error.message : String(error));
  }
}

const NOT_FOUND = 'httpcli not found in PATH';
const BLOCKED = 'URL blocked: internal/private addresses not allowed';

async function handleHttpGet(request: PodRequest, context: HttpcliContext): Promise<Outcome> {
  const { values, error } = decodeParams(request, HTTP_GET_SPEC);
  if (error) return failure(request.id, CodeInvalidParams, `Invalid params: ${error}`);
  const url = str(values, 'url');
  // Validate required params first
  if (url === '') return failure(request.id, CodeInvalidParams, 'Missing required parameter: url');
  // Security: Block internal URLs unless explicitly allowed
  if (values.allow_internal !== true && isInternalURL(url)) return failure(request.id, CodeInvalidParams, BLOCKED);
  if (context.httpcliPath === '') return failure(request.id, CodePodError, NOT_FOUND);

  const args = ['get', url, '-o', 'json'];
  for (const [key, value] of entries(values, 'headers')) args.push('-H', `${key}: ${value}`);
  const timeout = int(values, 'timeout');
  if (timeout > 0) args.push('-t', String(timeout));
  return runHttpcli(request.id, context, args, 'response');
}

async function handleHttpPost(request: PodRequest, context: HttpcliContext): Promise<Outcome> {
  const { values, error } = decodeParams(request, HTTP_POST_SPEC);
  if (error) return failure(request.id, CodeInvalidParams, `Invalid params: ${error}`);
  const url = str(values, 'url');
  if (url === '') return failure(request.id, CodeInvalidParams, 'Missing required parameter: url');
  if (values.allow_internal !== true && isInternalURL(url)) return failure(request.id, CodeInvalidParams, BLOCKED);
  if (context.httpcliPath === '') return failure(request.id, CodePodError, NOT_FOUND);

  const args = ['post', url, '-o', 'json'];
  const body = str(values, 'body');
  if (body !== '') args.push('-d', body);
  const contentType = str(values, 'content_type');
  if (contentType !== '') args.push('-c', contentType);
  for (const [key, value] of entries(values, 'headers')) args.push('-H', `${key}: ${value}`);
  const timeout = int(values, 'timeout');
  if (timeout > 0) args.push('-t', String(timeout));
  return runHttpcli(request.id, context, args, 'response');
}

async function handleExecuteHttpFile(request: PodRequest, context: HttpcliContext): Promise<Outcome> {
  const { values, error } = decodeParams(request, EXECUTE_HTTP_FILE_SPEC);
  if (error) return failure(request.id, CodeInvalidParams, `Invalid params: ${error}`);
  const filePath = str(values, 'file_path');
  if (filePath === '') return failure(request.id, CodeInvalidParams, 'Missing required parameter: file_path');
  // Security: Validate file path
  if (filePath.includes('..')) return failure(request.id, CodeInvalidParams, 'Path traversal not allowed');
  if (context.httpcliPath === '') return failure(request.id, CodePodError, NOT_FOUND);

  const args = ['--file', filePath, '-o', 'json'];
  for (const [key, value] of entries(values, 'variables')) args.push('--var', `${key}=${value}`);
  const requestName = str(values, 'request_name');
  if (requestName !== '') args.push('--request-name', requestName);
  return runHttpcli(request.id, context, args, 'response');
}

async function handleBenchmark(request: PodRequest, context: HttpcliContext): Promise<Outcome> {
  const { values, error } = decodeParams(request, BENCHMARK_SPEC);
  if (error) return failure(request.id, CodeInvalidParams, `Invalid params: ${error}`);
  const url = str(values, 'url');
  if (url === '') return failure(request.id, CodeInvalidParams, 'Missing required parameter: url');
  if (context.httpcliPath === '') return failure(request.id, CodePodError, NOT_FOUND);

  // Security: Limit requests to prevent abuse
  let requests = int(values, 'requests');
  let concurrency = int(values, 'concurrency');
  if (requests > 10000) requests = 10000;
  if (requests <= 0) requests = 100;
  if (concurrency > 100) concurrency = 100;
  if (concurrency <= 0) concurrency = 10;

  const args = ['benchmark', '-n', String(requests), '-c', String(concurrency), url];
  return runHttpcli(request.id, context, args, 'output');
}

async function handleTestMcpServer(request: PodRequest, context: HttpcliContext): Promise<Outcome> {
  const { values, error } = decodeParams(request, TEST_MCP_SERVER_SPEC);
  if (error) return failure(request.id, CodeInvalidParams, `Invalid params: ${error}`);
  const testFile = str(values, 'test_file');
  if (testFile === '') return failure(request.id, CodeInvalidParams, 'Missing required parameter: test_file');
  if (testFile.includes('..')) return failure(request.id, CodeInvalidParams, 'Path traversal not allowed');
  if (context.httpcliPath === '') return failure(request.id, CodePodError, NOT_FOUND);

  const args = ['mcp', testFile];
  const transport = str(values, 'transport');
  if (transport !== '') args.push('--transport', transport);
  const serverURL = str(values, 'server_url');
  if (serverURL !== '') args.push('--server', serverURL);
  const command = str(values, 'server_command');
  if (command !== '') args.push('--command', command);
  return runHttpcli(request.id, context, args, 'output');
}

export async function handleRequest(request: PodRequest, context: HttpcliContext): Promise<Outcome> {
  switch (request.method) {
    case 'ping':
      return success(request.id, { pod: 'httpcli', status: 'ok' });
    case 'shutdown':
      return { ...success(request.id, { status: 'shutting_down' }), exit: true };
    case 'http_get':
      return handleHttpGet(request, context);
    case 'http_post':
      return handleHttpPost(request, context);
    case 'execute_http_file':
      return handleExecuteHttpFile(request, context);
    case 'benchmark':
      return handleBenchmark(request, context);
    case 'test_mcp_server':
      return handleTestMcpServer(request, context);
    default:
      return failure(request.id, CodeMethodNotFound, `Method not found: ${request.method}`);
  }
}
