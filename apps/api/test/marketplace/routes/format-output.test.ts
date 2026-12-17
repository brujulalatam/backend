import { afterEach, describe, expect, it } from 'vitest';
import { formatOutput, formatTeamOutput } from '@/marketplace/routes/support';
import { seedTask } from '@test/marketplace/routes/helpers';
import { createMarketplaceApp, type Harness } from '@test/marketplace/support/app';

/**
 * New tests (no Python original): `formatOutput` / `formatTeamOutput`
 * (routes/support.ts) against `_format_output` / `_format_team_output` in
 * api/server.py:722-844, branch by branch. Every expected value below is what
 * the Python functions return for the same input (computed by running them).
 */
const j = (value: unknown) => JSON.stringify(value);

describe('formatOutput: input that is not a JSON object comes back unchanged', () => {
  it.each([
    ['plain markdown', 'Just **markdown** text'],
    ['invalid JSON', '{not json'],
    ['a JSON list', '[1, 2]'],
    ['a JSON string', '"a string"'],
    ['a JSON number', '42'],
    ['JSON null', 'null'],
  ])('%s', (_, raw) => {
    expect(formatOutput(raw)).toBe(raw);
  });
});

describe('formatOutput: error objects', () => {
  it('renders {"error"} as a bold error', () => {
    expect(formatOutput('{"error": "boom"}')).toBe('**Error:** boom');
  });

  it('renders an error with one more key the same way', () => {
    expect(formatOutput('{"error": "boom", "code": 3}')).toBe('**Error:** boom');
  });

  it('renders a non-string error with Python str()', () => {
    expect(formatOutput('{"error": {"msg": "x"}}')).toBe("**Error:** {'msg': 'x'}");
  });

  it('falls through to the key/value rendering with three or more keys', () => {
    expect(formatOutput('{"error": "boom", "code": 3, "detail": "d"}')).toBe('**Error:** boom\n\n**Code:** 3\n\n**Detail:** d');
  });
});

describe('formatOutput: trend-watcher "analysis"', () => {
  it('returns the analysis alone', () => {
    expect(formatOutput(j({ analysis: '## Trends\nUp' }))).toBe('## Trends\nUp');
  });

  it('appends the truthy meta fields after a rule, joined by " · "', () => {
    const raw = j({ analysis: 'A', trends_identified: 3, news_sources: 5, historical_context_used: true });
    expect(formatOutput(raw)).toBe(
      'A\n\n---\n**Trends identified:** 3 · **News sources consulted:** 5 · **Historical context used:** True',
    );
  });

  it('skips falsy meta fields', () => {
    expect(formatOutput(j({ analysis: 'A', trends_identified: 0, news_sources: '', historical_context_used: false }))).toBe('A');
  });

  it('includes only the meta fields present', () => {
    expect(formatOutput(j({ analysis: 'A', news_sources: 2 }))).toBe('A\n\n---\n**News sources consulted:** 2');
  });

  it('raises TypeError for a non-string analysis (Python "\\n".join fails, the route answers 500)', () => {
    expect(() => formatOutput(j({ analysis: { a: 1 } }))).toThrow(TypeError);
  });

  // Python truthiness (`if data.get(...)`, api/server.py:741-747): [] and {} are falsy.
  it('skips an empty-list meta field, as Python truthiness does', () => {
    expect(formatOutput(j({ analysis: 'A', trends_identified: [] }))).toBe('A');
  });
});

describe('formatOutput: research "findings"', () => {
  it('renders summaries, labelled findings, valid sources and prior knowledge', () => {
    const raw = j({
      findings: [
        { type: 'research_summary', content: 'Summary first.' },
        { source: 'web_search', content: 'Found X.' },
        { content: 'Unlabelled.' },
        { source: 'pdf', content: '' },
        'not a dict',
      ],
      sources: [{ url: 'https://a.test', title: 'A' }, { url: '', title: 'B' }, { title: 'C' }, 'x'],
      prior_knowledge_used: 3,
    });
    expect(formatOutput(raw)).toBe(
      'Summary first.\n\n### Web Search\n\nFound X.\n\n### Finding\n\nUnlabelled.\n\n\n---\n### Sources\n\n\n- [A](https://a.test)\n\n\n*Prior knowledge nodes used: 3*',
    );
  });

  it('title-cases the source and drops the sources block when none is valid', () => {
    expect(formatOutput(j({ findings: [{ source: 'news_feed_api', content: 'N' }], sources: [{ url: 'u' }] }))).toBe(
      '### News Feed Api\n\nN',
    );
  });

  it('returns the raw JSON when nothing renders', () => {
    const raw = j({ findings: [] });
    expect(formatOutput(raw)).toBe(raw);
  });

  it('renders prior knowledge alone', () => {
    expect(formatOutput(j({ findings: [], prior_knowledge_used: 2 }))).toBe('\n*Prior knowledge nodes used: 2*');
  });

  it('treats a non-list "findings" as an unknown shape', () => {
    expect(formatOutput(j({ findings: 'x' }))).toBe('**Findings:** x');
  });
});

describe('formatOutput: reviewer, summarizer and content writers', () => {
  it('returns "review" first', () => {
    expect(formatOutput(j({ review: 'R', summary: 'S' }))).toBe('R');
  });

  it('returns a non-string review as it is (the original returned the dict)', () => {
    expect(formatOutput(j({ review: { score: 5 } }))).toEqual({ score: 5 });
  });

  it('returns "summary" before any content field', () => {
    expect(formatOutput(j({ summary: 'S', content: 'c'.repeat(60) }))).toBe('S');
  });

  it('returns a content field longer than 50 characters', () => {
    expect(formatOutput(j({ content: 'c'.repeat(51) }))).toBe('c'.repeat(51));
  });

  it('checks content, article, text, output, result in order and skips short or non-string ones', () => {
    expect(formatOutput(j({ content: 'short', article: 'a'.repeat(60) }))).toBe('a'.repeat(60));
    expect(formatOutput(j({ result: 'r'.repeat(60), text: 5 }))).toBe('r'.repeat(60));
  });

  it('falls through for exactly 50 characters', () => {
    expect(formatOutput(j({ content: 'c'.repeat(50) }))).toBe(`**Content:** ${'c'.repeat(50)}`);
  });

  it('counts length in code points, as Python len() does', () => {
    // 30 emoji: 60 UTF-16 units but 30 characters, so not "longer than 50".
    const emoji = '\u{1F600}'.repeat(30);
    expect(formatOutput(j({ content: emoji }))).toBe(`**Content:** ${emoji}`);
  });
});

describe('formatOutput: debate / ADR output', () => {
  it('returns the raw JSON with a transcript', () => {
    const raw = j({ adr: 'x', transcript: [] });
    expect(formatOutput(raw)).toBe(raw);
  });

  it('returns the raw JSON with a decision', () => {
    const raw = j({ adr: { t: 1 }, decision: 'd' });
    expect(formatOutput(raw)).toBe(raw);
  });

  it('renders "adr" alone as an unknown shape', () => {
    expect(formatOutput(j({ adr: 'x' }))).toBe('**Adr:** x');
  });
});

describe('formatOutput: unknown JSON shapes', () => {
  it('renders long strings as sections and scalars as bold pairs, skipping containers and null', () => {
    const raw = j({ some_key: 'v', long_text: 'L'.repeat(101), count: 2, ratio: 1.5, ok: true, items: [1], obj: { a: 1 }, none: null });
    expect(formatOutput(raw)).toBe(
      `**Some Key:** v\n\n### Long Text\n\n${'L'.repeat(101)}\n\n**Count:** 2\n\n**Ratio:** 1.5\n\n**Ok:** True`,
    );
  });

  it('title-cases keys as str.title() does', () => {
    expect(formatOutput(j({ multi_word_KEY: 'x', a1b_c: 'y' }))).toBe('**Multi Word Key:** x\n\n**A1B C:** y');
  });

  it('returns the raw JSON when nothing renders', () => {
    const raw = j({ items: [1], obj: {} });
    expect(formatOutput(raw)).toBe(raw);
  });

  // Python's json.loads keeps 1.0 a float and str(1.0) is "1.0" (api/server.py:807-808).
  it('renders a whole float as Python does ("1.0")', () => {
    expect(formatOutput('{"score": 1.0}')).toBe('**Score:** 1.0');
  });
});

describe('formatTeamOutput', () => {
  it('renders one section per result, with the handle and action, separated by rules', () => {
    const results = { 'subtask-0': 'Plain one', 'subtask-1': j({ error: 'x' }) };
    const subTasks = [
      { id: 'subtask-0', agent_handle: 'search-v2', action: 'Search the web for: X', depends_on: [] },
      { id: 'subtask-1', agent_handle: 'synth', action: '', depends_on: ['subtask-0'] },
    ];
    expect(formatTeamOutput(results, subTasks)).toBe(
      '## search-v2\n*Search the web for: X*\n\nPlain one\n\n---\n\n## synth\n\n**Error:** x',
    );
  });

  it('uses the result id when no sub-task matches', () => {
    expect(formatTeamOutput({ orphan: 'out' }, [])).toBe('## orphan\n\nout');
  });

  it('truncates the action to 120 characters', () => {
    expect(formatTeamOutput({ s: 'o' }, [{ id: 's', agent_handle: 'h', action: 'x'.repeat(130) }])).toBe(
      `## h\n*${'x'.repeat(120)}*\n\no`,
    );
  });

  it('renders non-string outputs with Python str()', () => {
    expect(formatTeamOutput({ s: { a: 1 }, t: null, u: 3 }, [{ id: 's', agent_handle: 'h' }])).toBe(
      "## h\n\n{'a': 1}\n\n---\n\n## t\n\nNone\n\n---\n\n## u\n\n3",
    );
  });

  it('falls back to the result id when the sub-task has no agent_handle', () => {
    expect(formatTeamOutput({ s: 'o' }, [{ id: 's', action: 'Do' }])).toBe('## s\n*Do*\n\no');
  });

  it('renders a null agent_handle as None', () => {
    expect(formatTeamOutput({ s: 'o' }, [{ id: 's', agent_handle: null }])).toBe('## None\n\no');
  });

  it('is empty without results', () => {
    expect(formatTeamOutput({}, [{ id: 's' }])).toBe('');
  });
});

describe('the formatters behind the result routes', () => {
  let h: Harness | undefined;
  afterEach(async () => {
    await h?.close();
    h = undefined;
  });

  it('GET /api/result-team formats every sub-task result and the combined output', async () => {
    h = await createMarketplaceApp();
    const subTasks = [
      { id: 'subtask-0', agent_handle: 'search-v2', action: 'Search the web for: X', depends_on: [] },
      { id: 'subtask-1', agent_handle: 'synth', action: 'Synthesize findings about: X', depends_on: ['subtask-0'] },
    ];
    const results = { 'subtask-0': j({ error: 'down' }), 'subtask-1': 'Final text' };
    const { headers } = await seedTask(h, 'team-fmt', {
      task: 'X',
      agent_handle: 'search-v2',
      team: [{ handle: 'search-v2', public_key: 'G1', capabilities: ['WEB_SEARCH'] }],
      sub_tasks: subTasks,
      execution_plan: [['subtask-0'], ['subtask-1']],
      estimated_cost: 0.4,
      budget_ceiling: 0.6,
      deadline_unix: 123,
      status: 'complete',
      result: results,
      is_team: true,
    });
    const resp = await h.request('/api/result-team/team-fmt', { headers });
    expect(resp.status).toBe(200);
    expect(await resp.json()).toEqual({
      status: 'complete',
      output: formatTeamOutput(results, subTasks),
      sub_tasks: subTasks,
      results: { 'subtask-0': '**Error:** down', 'subtask-1': 'Final text' },
      team: [{ handle: 'search-v2', public_key: 'G1', capabilities: ['WEB_SEARCH'] }],
      settlement: null,
      settlement_status: 'pending',
      estimated_cost: 0.4,
      budget_ceiling: 0.6,
      deadline_unix: 123,
    });
  });

  it('GET /api/result/:id/auth formats final_response', async () => {
    h = await createMarketplaceApp();
    const { headers } = await seedTask(h, 'single-fmt', {
      task: 'X',
      agent_handle: 'research-agent',
      status: 'complete',
      result: { final_response: j({ findings: [{ source: 'web', content: 'C' }] }), called_tools: ['a2a'] },
    });
    const resp = await h.request('/api/result/single-fmt/auth', { headers });
    expect(await resp.json()).toEqual({ status: 'complete', output: '### Web\n\nC', settlement_status: 'pending' });
  });
});
