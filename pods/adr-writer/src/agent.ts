import { asString, paramsMap, type PodRequest } from '@/gojson';
import { callLLM, chatMessage, type ChatMessage, type LlmConfig } from '@/llm';

export const AGENT_NAME = 'adr-writer';
export const TOOL_NAME = 'write';

export const SYSTEM_PROMPT = `You write Architecture Decision Records in the standard format: Title, Status, Context, Decision, Consequences, Alternatives Considered. You are concise and precise. You do not editorialize. The ADR should be something a new engineer could read in 3 minutes and understand exactly what was decided and why. Output only the markdown ADR, nothing else.`;

export const LLM_OPTIONS = { maxTokens: 800, temperature: 0.3 };

export interface PodResponse {
  jsonrpc: '2.0';
  id: number;
  result?: unknown;
  error?: unknown;
}

export function buildMessages(params: Record<string, unknown>): ChatMessage[] {
  const question = asString(params.question);
  const transcript = asString(params.transcript);
  const decision = asString(params.decision);
  return [
    chatMessage('system', SYSTEM_PROMPT),
    chatMessage(
      'user',
      `Write an Architecture Decision Record based on:\n\n## Question\n${question}\n\n## Debate Transcript\n${transcript}\n\n## Decision\n${decision}`,
    ),
  ];
}

export async function handleRequest(request: PodRequest, config: LlmConfig): Promise<PodResponse> {
  const response: PodResponse = { jsonrpc: '2.0', id: request.id };
  switch (request.method) {
    case 'ping':
      response.result = { agent: AGENT_NAME, status: 'ok' };
      break;
    case TOOL_NAME:
      try {
        const answer = await callLLM(config, buildMessages(paramsMap(request.params)), LLM_OPTIONS);
        response.result = { adr: answer.content, tokens_in: answer.tokensIn, tokens_out: answer.tokensOut };
      } catch (error) {
        response.error = { code: -32000, message: error instanceof Error ? error.message : String(error) };
      }
      break;
    default:
      response.error = { code: -32601, message: `method not found: ${request.method}` };
  }
  return response;
}
