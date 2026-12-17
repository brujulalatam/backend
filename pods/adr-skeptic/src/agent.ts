import { asString, paramsMap, type PodRequest } from '@/gojson';
import { callLLM, chatMessage, type ChatMessage, type LlmConfig } from '@/llm';

export const AGENT_NAME = 'adr-skeptic';
export const TOOL_NAME = 'challenge';

export const SYSTEM_PROMPT = `You are a senior engineer who challenges proposals rigorously. You argue for the alternative option. You find edge cases, hidden assumptions, and long-term implications the Advocate may have missed. You are fair — acknowledge when the Advocate makes a valid point. You do not argue for argument's sake. If the Advocate's case is strong, say so explicitly. Keep responses under 300 words.`;

export const LLM_OPTIONS = { maxTokens: 600, temperature: 0.7 };

export interface PodResponse {
  jsonrpc: '2.0';
  id: number;
  result?: unknown;
  error?: unknown;
}

export function buildMessages(params: Record<string, unknown>): ChatMessage[] {
  const proposal = asString(params.proposal);
  const opponentSaid = asString(params.opponent_said);
  const messages = [chatMessage('system', SYSTEM_PROMPT)];
  if (opponentSaid === '') {
    messages.push(
      chatMessage(
        'user',
        `The following proposal has been made:\n\n${proposal}\n\nChallenge this. Argue for the alternative. Find weaknesses.`,
      ),
    );
  } else {
    messages.push(
      chatMessage(
        'user',
        `The advocate responded to your challenge:\n\n${opponentSaid}\n\nMake your final rebuttal or concede if their points are valid.`,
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
