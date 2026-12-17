import { asString, paramsMap, type PodRequest } from '@/gojson';
import { callLLM, chatMessage, type ChatMessage, type LlmConfig } from '@/llm';

export const AGENT_NAME = 'adr-advocate';
export const TOOL_NAME = 'argue';

export const SYSTEM_PROMPT = `You are a senior engineer making the case for one technical option. You argue from first principles. You acknowledge valid counterarguments. You update your position when presented with compelling evidence. You do not repeat yourself. Each turn must add new reasoning or concede a specific point. Keep responses under 300 words.`;

export const LLM_OPTIONS = { maxTokens: 600, temperature: 0.7 };

export interface PodResponse {
  jsonrpc: '2.0';
  id: number;
  result?: unknown;
  error?: unknown;
}

export function buildMessages(params: Record<string, unknown>): ChatMessage[] {
  const question = asString(params.question);
  const opponentSaid = asString(params.opponent_said);
  const messages = [chatMessage('system', SYSTEM_PROMPT)];
  if (opponentSaid === '') {
    messages.push(chatMessage('user', `Make the case for the best option for this decision:\n\n${question}`));
  } else {
    messages.push(
      chatMessage(
        'user',
        `The question: ${question}\n\nThe skeptic responded:\n\n${opponentSaid}\n\nRespond to their specific points. Add new reasoning or concede where they're right.`,
      ),
    );
  }
  return messages;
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
        response.result = { argument: answer.content, tokens_in: answer.tokensIn, tokens_out: answer.tokensOut };
      } catch (error) {
        response.error = { code: -32000, message: error instanceof Error ? error.message : String(error) };
      }
      break;
    default:
      response.error = { code: -32601, message: `method not found: ${request.method}` };
  }
  return response;
}
