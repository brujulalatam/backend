import type { PodContext } from '@/context';
import { firstChoice } from '@/llm';
import { type Dict, isDict, pyGet, pyIter, pyLen, pyOr, pySlice, pyStr, pyStringSlice, pyStrip, pyTruthy } from '@/py';

const TREND_WORDS = ['new', 'growing', 'stable', 'declining'];

export async function llmCall(ctx: PodContext, prompt: string, maxTokens = 600): Promise<string> {
  const resp = await ctx.client.chat.completions.create({
    model: ctx.model,
    messages: [{ role: 'user', content: prompt }],
    temperature: 0.3,
    max_tokens: maxTokens,
  });
  return firstChoice(resp).message.content || '';
}

export async function handleWatch(ctx: PodContext, params: unknown): Promise<Dict> {
  const topic = pyGet(params, 'topic', pyGet(params, 'message', ''));
  const category = pyGet(params, 'category', 'tech');

  // 1. Get current trends
  const news = pyTruthy(topic)
    ? await ctx.pods.callSafe('kurai.news_search', { query: topic, time_range: 'week' })
    : await ctx.pods.callSafe('kurai.trending_news', {});

  const newsResults = isDict(news) ? pyGet(news, 'results', []) : [];

  // 2. Check Hebbian for historical context
  const searchQuery = pyTruthy(topic) ? topic : `trending ${pyStr(category)} news`;
  const prior = await ctx.pods.callSafe('hebbian.search', { query: searchQuery, top_k: 5 });
  const priorResults = isDict(prior) ? pyGet(prior, 'results', []) : [];
  let priorContext = '';
  if (pyTruthy(priorResults)) {
    priorContext = pyIter(priorResults)
      .map((r) => `- ${pyStr(pyGet(r, 'content', ''))}`)
      .join('\n');
  }

  // 3. Build trend analysis
  const newsSnippets = pyIter(pySlice(newsResults, 8))
    .map((r) => `- [${pyStr(pyGet(r, 'title', ''))}]: ${pyStr(pyGet(r, 'snippet', ''))}`)
    .join('\n');

  const topicPart = pyTruthy(topic) ? `: ${pyStr(topic)}` : '';
  let prompt =
    `Trend Analysis${topicPart} (${pyStr(category)})\n\n` +
    `## Current News/Trends:\n${newsSnippets ? newsSnippets : 'No current trends found.'}\n`;
  if (priorContext) {
    prompt += `\n## Historical Context (from memory):\n${priorContext}\n`;
  }
  prompt +=
    '\nAnalyze these trends:\n' +
    '1. Identify the top 3-5 key trends\n' +
    '2. For each trend: is it NEW, GROWING, STABLE, or DECLINING?\n' +
    '3. Compare with historical context — what changed?\n' +
    '4. Flag any surprising developments\n' +
    '\n' +
    'Format as a structured trend report.';

  const analysis = await llmCall(ctx, prompt, 800);

  // 4. Store trend snapshot in Hebbian
  if (analysis) {
    await ctx.pods.callSafe('hebbian.ingest', {
      question: `Trend analysis: ${pyStr(pyOr(topic, category))}`,
      answer: pyStringSlice(analysis, 500),
      pulled_ids: pyIter(priorResults).map((r) => pyGet(r, 'id', '')),
    });
  }

  const trendsIdentified: string[] = [];
  for (const lineText of analysis.split('\n')) {
    const lineLower = lineText.toLowerCase();
    if (TREND_WORDS.some((w) => lineLower.includes(w))) {
      trendsIdentified.push(pyStrip(pyStrip(lineText, '- ')));
    }
  }

  return {
    topic: pyOr(topic, '(general)'),
    category,
    analysis,
    trends_identified: trendsIdentified.length,
    news_sources: pyLen(newsResults),
    historical_context_used: pyLen(priorResults),
  };
}
