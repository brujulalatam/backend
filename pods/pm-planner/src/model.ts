import type { ChatCompletionMessage, ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import type { PodContext } from '@/context';
import { firstChoice } from '@/llm';
import { PLAN_TOOL } from '@/plan-tool';
import { PlanError, validate } from '@/plan';
import { RETRY_PREFIX, SYSTEM } from '@/prompts';
import { type Dict, errorText, pyLen, pyStr, pyStringSlice, pyStrip } from '@/py';

/**
 * The arguments of the deliver_plan call, by name. By name and not by
 * position: a model that emits two calls does not promise an order, and
 * indexing the first one silently drops a plan that arrived second.
 */
export function extract(message: ChatCompletionMessage, maxTokens: number): unknown {
  const calls = message.tool_calls || [];
  for (const call of calls) {
    if (!('function' in call) || call.function?.name !== 'deliver_plan') continue;
    const raw = call.function.arguments || '';
    try {
      return JSON.parse(raw);
    } catch (exc) {
      // Nearly always truncation. Saying so points at max_tokens instead of
      // sending someone to look for a malformed prompt.
      throw new PlanError(
        `the model's plan was not valid JSON (${errorText(exc)}); it is ` +
          `${pyLen(raw)} characters and was probably cut off — raise ` +
          `PM_MAX_TOKENS (currently ${maxTokens})`,
      );
    }
  }
  const text = pyStrip(message.content || '');
  throw new PlanError('the model answered without calling deliver_plan' + (text ? `: ${pyStringSlice(text, 200)}` : ''));
}

/** One call, and one retry that carries the reason the first was rejected. */
export async function ask(ctx: PodContext, instruction: string, userContent: string): Promise<Dict> {
  const { config } = ctx;
  if (!config.apiKey) {
    throw new PlanError('OPENROUTER_API_KEY is not set, so there is no model to plan with');
  }

  const messages: ChatCompletionMessageParam[] = [
    { role: 'system', content: `${SYSTEM}\n\n${instruction}` },
    { role: 'user', content: userContent },
  ];

  let last: PlanError | undefined;
  for (const attempt of [1, 2]) {
    let response;
    try {
      response = await ctx.client.chat.completions.create({
        model: config.model,
        messages,
        tools: [PLAN_TOOL],
        tool_choice: { type: 'function', function: { name: 'deliver_plan' } },
        temperature: config.temperature,
        max_tokens: config.maxTokens,
      });
    } catch (exc) {
      // The provider's own words: a rate limit or a dead model id tells the
      // person exactly what to change.
      throw new PlanError(`the model provider refused the request: ${errorText(exc)}`);
    }

    const choice = firstChoice(response);
    if (choice.finish_reason === 'length') {
      throw new PlanError(
        `the model hit its ${config.maxTokens}-token ceiling before finishing ` + `the plan — raise PM_MAX_TOKENS`,
      );
    }
    try {
      return validate(extract(choice.message, config.maxTokens));
    } catch (exc) {
      if (!(exc instanceof PlanError)) throw exc;
      last = exc;
      if (attempt === 2) break;
      messages.push({ role: 'assistant', content: pyStr(choice.message.content || '') });
      messages.push({ role: 'user', content: RETRY_PREFIX.replace('{reason}', () => exc.message) });
    }
  }

  throw new PlanError(`the model failed twice: ${last?.message ?? 'None'}`);
}
