import type { PodContext } from '@/context';
import { firstChoice } from '@/llm';
import {
  type Dict,
  PyError,
  isDict,
  pyGet,
  pyIter,
  pyLen,
  pySlice,
  pyStr,
  pyStrip,
  pyTruthy,
  pyTypeName,
} from '@/py';

const QUERY_SEPARATORS = [' for: ', ' about: ', ' on: ', ' in: '];
const QUERY_PREFIXES = ['research:', 'review:', 'analyze:'];

export async function llmCall(ctx: PodContext, prompt: string, maxTokens = 500): Promise<string> {
  const resp = await ctx.client.chat.completions.create({
    model: ctx.model,
    messages: [{ role: 'user', content: prompt }],
    temperature: 0.3,
    max_tokens: maxTokens,
  });
  return firstChoice(resp).message.content || '';
}

/** Extract the actual research query, stripping action prefixes. */
export function extractQuery(raw: unknown): string {
  if (typeof raw !== 'string') {
    if (Array.isArray(raw) || isDict(raw)) {
      const contains = QUERY_SEPARATORS.some((sep) =>
        Array.isArray(raw) ? raw.includes(sep) : Object.prototype.hasOwnProperty.call(raw, sep),
      );
      throw new PyError(`'${pyTypeName(raw)}' object has no attribute '${contains ? 'split' : 'lower'}'`);
    }
    throw new PyError(`argument of type '${pyTypeName(raw)}' is not iterable`);
  }
  // Handle patterns like "Search the web for: X", "Research: X", "Use X on: Y"
  for (const sep of QUERY_SEPARATORS) {
    const at = raw.indexOf(sep);
    if (at !== -1) return pyStrip(raw.slice(at + sep.length));
  }
  const lower = raw.toLowerCase();
  if (QUERY_PREFIXES.some((prefix) => lower.startsWith(prefix))) {
    return pyStrip(raw.slice(raw.indexOf(':') + 1));
  }
  return raw;
}

export async function handleResearch(ctx: PodContext, params: unknown): Promise<Dict> {
  const raw = pyGet(params, 'query', pyGet(params, 'message', ''));
  if (!pyTruthy(raw)) return { error: 'query is required' };
  const query = extractQuery(raw);

  const depth = pyGet(params, 'depth', 'standard');
  const findings: Dict[] = [];
  const sources: Dict[] = [];

  // 1. Check Hebbian for prior knowledge
  const prior = await ctx.pods.callSafe('hebbian.search', { query, top_k: 5 });
  const priorResults = isDict(prior) ? pyGet(prior, 'results', []) : [];
  let priorContext = '';
  if (pyTruthy(priorResults)) {
    const lines = pyIter(priorResults).map((r) => `- ${pyStr(pyGet(r, 'content', ''))}`);
    priorContext = lines.join('\n');
    findings.push({
      type: 'prior_knowledge',
      content: priorContext,
      source: 'hebbian_knowledge_graph',
    });
  }

  // 2. Web search (via search supervisor — quality gate + Tavily fallback)
  const searchResult = await ctx.pods.callSafe('search.smart_search', { query });
  const webResults = isDict(searchResult) ? pyGet(searchResult, 'results', []) : [];

  for (const r of pyIter(pySlice(webResults, 5))) {
    sources.push({ title: pyGet(r, 'title', ''), url: pyGet(r, 'url', '') });
  }

  const snippets = pyIter(pySlice(webResults, 5))
    .map(
      (r) =>
        `- [${pyStr(pyGet(r, 'title', ''))}](${pyStr(pyGet(r, 'url', ''))}): ${pyStr(pyGet(r, 'snippet', ''))}`,
    )
    .join('\n');

  // 3. Summarize with LLM
  let prompt = `Research topic: ${query}\n\n`;
  if (priorContext) {
    prompt += `## Prior Knowledge (from memory):\n${priorContext}\n\n`;
  }
  if (snippets) {
    prompt += `## Web Search Results:\n${snippets}\n\n`;
  }
  prompt +=
    'Synthesize a comprehensive research summary. Include key facts, cite sources, and identify any gaps in the available information. Be specific and factual.';

  const summary = await llmCall(ctx, prompt, depth === 'deep' ? 800 : 500);

  findings.push({
    type: 'research_summary',
    content: summary,
    source: 'llm_synthesis',
  });

  // 4. Store in Hebbian
  if (summary) {
    await ctx.pods.callSafe('hebbian.ingest', {
      question: query,
      answer: summary,
      pulled_ids: pyIter(priorResults).map((r) => pyGet(r, 'id', '')),
    });
  }

  return {
    query,
    findings,
    sources,
    prior_knowledge_used: pyLen(priorResults),
  };
}
