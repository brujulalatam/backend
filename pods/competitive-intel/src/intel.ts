import type { PodContext } from '@/context';
import { firstChoice } from '@/llm';
import { type Dict, isDict, pyGet, pyIter, pyJoin, pyLen, pySlice, pyStr, pyStrip, pyTruthy } from '@/py';

const DEFAULT_ASPECTS = ['product', 'pricing', 'recent news', 'strengths', 'weaknesses'];

export async function llmCall(ctx: PodContext, prompt: string, maxTokens = 600): Promise<string> {
  const resp = await ctx.client.chat.completions.create({
    model: ctx.model,
    messages: [{ role: 'user', content: prompt }],
    temperature: 0.2,
    max_tokens: maxTokens,
  });
  return firstChoice(resp).message.content || '';
}

function titledSnippets(results: unknown): string {
  return pyIter(pySlice(results, 5))
    .map((r) => `- [${pyStr(pyGet(r, 'title', ''))}]: ${pyStr(pyGet(r, 'snippet', ''))}`)
    .join('\n');
}

export async function handleIntel(ctx: PodContext, params: unknown): Promise<Dict> {
  const target = pyGet(params, 'target', pyGet(params, 'message', ''));
  if (!pyTruthy(target)) return { error: 'target company/product is required' };

  let aspects = pyGet(params, 'aspects', [...DEFAULT_ASPECTS]);
  if (typeof aspects === 'string') {
    aspects = aspects.split(',').map((a) => pyStrip(a));
  }

  // 1. Check Hebbian for prior intel
  const prior = await ctx.pods.callSafe('hebbian.search', {
    query: `competitive intelligence ${pyStr(target)}`,
    top_k: 5,
  });
  const priorResults = isDict(prior) ? pyGet(prior, 'results', []) : [];
  let priorContext = '';
  if (pyTruthy(priorResults)) {
    priorContext = pyIter(priorResults)
      .map((r) => `- ${pyStr(pyGet(r, 'content', ''))}`)
      .join('\n');
  }

  // 2. Web search for company info
  const web = await ctx.pods.callSafe('kurai.web_search', { query: `${pyStr(target)} company product overview` });
  const webResults = isDict(web) ? pyGet(web, 'results', []) : [];

  // 3. News search for recent developments
  const news = await ctx.pods.callSafe('kurai.news_search', { query: target, time_range: 'month' });
  const newsResults = isDict(news) ? pyGet(news, 'results', []) : [];

  // 4. Build context
  const webSnippets = titledSnippets(webResults);
  const newsSnippets = titledSnippets(newsResults);

  let prompt = `Competitive Intelligence Report: ${pyStr(target)}\n\nAnalyze the following aspects: ${pyJoin(', ', aspects)}\n`;
  if (priorContext) {
    prompt += `\n## Prior Intelligence (from memory):\n${priorContext}\n`;
  }
  if (webSnippets) {
    prompt += `\n## Web Research:\n${webSnippets}\n`;
  }
  if (newsSnippets) {
    prompt += `\n## Recent News:\n${newsSnippets}\n`;
  }
  prompt +=
    '\nProduce a structured competitive intelligence report covering each aspect.\n' +
    'Note any changes from prior intelligence. Be specific with facts, numbers, and dates.';

  const analysis = await llmCall(ctx, prompt, 800);

  // 5. Store in Hebbian
  if (analysis) {
    await ctx.pods.callSafe('hebbian.ingest', {
      question: `Competitive intelligence on ${pyStr(target)}`,
      answer: analysis,
      pulled_ids: pyIter(priorResults).map((r) => pyGet(r, 'id', '')),
    });
  }

  return {
    target,
    aspects,
    analysis,
    sources_web: pyLen(webResults),
    sources_news: pyLen(newsResults),
    prior_intel_used: pyLen(priorResults),
  };
}
