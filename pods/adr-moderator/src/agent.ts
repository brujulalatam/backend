import type { ModeratorConfig } from '@/config';
import { runDebate, type ProgressEmitter } from '@/debate';
import { asString, paramsMap, type PodRequest } from '@/gojson';

export const AGENT_NAME = 'adr-moderator';

export interface PodResponse {
  jsonrpc: '2.0';
  id: number;
  result?: unknown;
  error?: unknown;
}

export async function handleRequest(
  request: PodRequest,
  config: ModeratorConfig,
  emitProgress: ProgressEmitter,
): Promise<PodResponse> {
  const response: PodResponse = { jsonrpc: '2.0', id: request.id };
  switch (request.method) {
    case 'ping':
      response.result = { agent: AGENT_NAME, status: 'ok' };
      break;
    case 'debate': {
      const params = paramsMap(request.params);
      let question = asString(params.question);
      if (question === '') question = asString(params.message);
      if (question === '') {
        response.error = { code: -32602, message: 'question is required' };
      } else {
        response.result = await runDebate(question, config, emitProgress);
      }
      break;
    }
    default:
      response.error = { code: -32601, message: `method not found: ${request.method}` };
  }
  return response;
}
