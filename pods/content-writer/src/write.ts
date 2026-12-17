import type { PodContext } from '@/context';
import { firstChoice } from '@/llm';
import {
  type Dict,
  isDict,
  pyGet,
  pyIter,
  pyLen,
  pySlice,
  pySplitWhitespace,
  pyStr,
  pyStringSlice,
  pyTruthy,
} from '@/py';

export async function llmCall(ctx: PodContext, prompt: string, maxTokens = 1000): Promise<string> {
  const resp = await ctx.client.chat.completions.create({
    model: ctx.model,
    messages: [{ role: 'user', content: prompt }],
    temperature: 0.5,
    max_tokens: maxTokens,
  });
  return firstChoice(resp).message.content || '';
}

export async function handleWrite(ctx: PodContext, params: unknown): Promise<Dict> {
  const topic = pyGet(params, 'topic', pyGet(params, 'message', ''));
  if (!pyTruthy(topic)) return { error: 'topic is required' };

  const fmt = pyGet(params, 'format', 'blog post');
  const tone = pyGet(params, 'tone', 'professional');

  // 1. Pull prior knowledge from Hebbian
  const prior = await ctx.pods.callSafe('hebbian.search', { query: topic, top_k: 5 });
  const priorResults = isDict(prior) ? pyGet(prior, 'results', []) : [];
  let priorContext = '';
  if (pyTruthy(priorResults)) {
    priorContext = pyIter(priorResults)
      .map((r) => `- ${pyStr(pyGet(r, 'content', ''))}`)
      .join('\n');
  }

  // 2. Web research for current information
  const web = await ctx.pods.callSafe('kurai.web_search', { query: topic });
  const webResults = isDict(web) ? pyGet(web, 'results', []) : [];
  const webSnippets = pyIter(pySlice(webResults, 5))
    .map(
      (r) =>
        `- [${pyStr(pyGet(r, 'title', ''))}](${pyStr(pyGet(r, 'url', ''))}): ${pyStr(pyGet(r, 'snippet', ''))}`,
    )
    .join('\n');

  // 3. Write the content
  let prompt = `Write a ${pyStr(fmt)} about: ${pyStr(topic)}\n\nTone: ${pyStr(tone)}\n`;
  if (priorContext) {
    prompt += `\n## Background Knowledge:\n${priorContext}\n`;
  }
  if (webSnippets) {
    prompt += `\n## Current Research:\n${webSnippets}\n`;
  }
  prompt +=
    `\nWrite a well-structured ${pyStr(fmt)} with:\n` +
    '- A compelling introduction\n' +
    '- Clear sections with headers\n' +
    '- Specific facts and examples (cite sources where possible)\n' +
    '- A conclusion with takeaways\n' +
    '\n' +
    `Output the full ${pyStr(fmt)} in markdown format.`;

  const content = await llmCall(ctx, prompt, 1500);

  // 4. Store in Hebbian for future reference
  if (content) {
    await ctx.pods.callSafe('hebbian.ingest', {
      question: `Content about ${pyStr(topic)}`,
      answer: pyStringSlice(content, 500), // Store summary, not full article
      pulled_ids: pyIter(priorResults).map((r) => pyGet(r, 'id', '')),
    });
  }

  return {
    topic,
    format: fmt,
    tone,
    content,
    sources: pyIter(pySlice(webResults, 5)).map((r) => ({ title: pyGet(r, 'title', ''), url: pyGet(r, 'url', '') })),
    prior_knowledge_used: pyLen(priorResults),
    word_count: pySplitWhitespace(content).length,
  };
}
