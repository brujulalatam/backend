import { asString, paramsMap, type PodRequest } from '@/gojson';
import { callLLM, chatMessage, type ChatMessage, type LlmConfig } from '@/llm';

export const AGENT_NAME = 'adr-decision-maker';
export const TOOL_NAME = 'decide';

export const SYSTEM_PROMPT = `You are a principal engineer who reads a completed debate and makes a final call. You cite specific arguments from the debate. You explain what convinced you and what you are trading off. You are not diplomatic — you pick one option and explain why clearly. Keep your decision under 300 words.`;

export const LLM_OPTIONS = { maxTokens: 600, temperature: 0.7 };

export interface PodResponse {
  jsonrpc: '2.0';
  id: number;
  result?: unknown;
  error?: unknown;
}

export function buildMessages(params: Record<string, unknown>): ChatMessage[] {
  const question = asString(params.question);
  const transcript = asString(params.transcript);
  return [
    chatMessage('system', SYSTEM_PROMPT),
    chatMessage(
      'user',
      `Question: ${question}\n\n## Debate Transcript:\n\n${transcript}\n\nRead the debate above. Make your decision. Pick one option. Cite specific arguments from the debate that convinced you.`,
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
        response.result = { decision: answer.content, tokens_in: answer.tokensIn, tokens_out: answer.tokensOut };
      } catch (error) {
        response.error = { code: -32000, message: error instanceof Error ? error.message : String(error) };
      }
      break;
    default:
      response.error = { code: -32601, message: `method not found: ${request.method}` };
  }
  return response;
}
