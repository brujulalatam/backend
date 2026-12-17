import type { Response } from 'express';
import {
  hhmmss,
  PyFloat,
  pyHead,
  pyJsonDumps,
  pyJsonLoads,
  pyStr,
  pyTitle,
  pyTruthy,
  pyTypeName,
} from '@/marketplace/common/py';
import type { ToolEntry, ToolRegistry } from '@/marketplace/stellar/tool-registry';

/**
 * Helpers shared by the marketplace controllers: the SSE framing of the
 * original `event_stream()` generators, the markdown formatting of agent
 * output, and small lookups that several routes repeat.
 */

/** Open an SSE response the way Starlette's `StreamingResponse(media_type="text/event-stream")` did. */
export function startSse(res: Response): void {
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.flushHeaders?.();
}

/** `send(event_type, message, data)` of the execute/debug streams. `data` is only included when truthy. */
export function sseEvent(type: string, message: string, data?: unknown): string {
  const event: Record<string, unknown> = { type, timestamp: hhmmss(), message };
  if (pyTruthy(data)) event.data = data;
  return `data: ${pyJsonDumps(event)}\n\n`;
}

/** `send(step, status, data)` of the onboarding stream. */
export function onboardEvent(step: string, status: string, data?: unknown): string {
  const event: Record<string, unknown> = { step, status, timestamp: hhmmss() };
  if (pyTruthy(data)) event.data = data;
  return `data: ${pyJsonDumps(event)}\n\n`;
}

/** `next((t for t in tools if t["handle"] == handle), None)`. */
export function findTool(tools: ToolEntry[], handle: unknown): ToolEntry | undefined {
  return tools.find((t) => t.handle === handle);
}

/** Registry entries with `rep_score` looked up (0 when the lookup fails), as the routes did in place. */
export async function withRep(registry: ToolRegistry, tools: ToolEntry[]): Promise<ToolEntry[]> {
  const out: ToolEntry[] = [];
  for (const tool of tools) {
    let rep: number;
    try {
      rep = await registry.getRep(tool.agent);
    } catch {
      rep = 0;
    }
    out.push({ ...tool, rep_score: rep });
  }
  return out;
}

/** `https://stellar.expert/explorer/{public|testnet}`. */
export function explorerBase(network: string): string {
  return `https://stellar.expert/explorer/${network === 'public' ? 'public' : 'testnet'}`;
}

/** `_agent_8004_id(handle)`: the 8004 id from `AGENT_8004_IDS` (a JSON object), or null. */
export function agent8004Id(handle: string, log?: (message: string) => void): number | null {
  const raw = (process.env.AGENT_8004_IDS ?? '').trim();
  if (!raw) return null;
  let mapping: unknown;
  try {
    mapping = JSON.parse(raw);
  } catch {
    log?.('AGENT_8004_IDS is not valid JSON; ignoring it');
    return null;
  }
  if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)) {
    log?.('AGENT_8004_IDS is not valid JSON; ignoring it');
    return null;
  }
  const value = (mapping as Record<string, unknown>)[handle];
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value) : null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'string' && /^\s*[+-]?\d+\s*$/.test(value)) return Number.parseInt(value, 10);
  return null;
}

function titleKey(key: string): string {
  return pyTitle(key.replace(/_/g, ' '));
}

/** `isinstance(value, dict)` for parsed JSON (a `PyFloat` is a number, not a dict). */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) && !(value instanceof PyFloat);
}

/** Python `dict.get(key, default)`: the default only when the key is absent, an explicit null stays null. */
function pyGet(record: Record<string, unknown>, key: string, fallback: unknown): unknown {
  return key in record ? record[key] : fallback;
}

/** Python `len(str)`. */
function pyLen(text: string): number {
  return Array.from(text).length;
}

/** `"\n".join(parts)`: Python refuses non-string items, so the route answers 500 as it did. */
function joinStrings(parts: unknown[], separator: string): string {
  parts.forEach((part, index) => {
    if (typeof part !== 'string') {
      throw new TypeError(`sequence item ${index}: expected str instance, ${pyTypeName(part)} found`);
    }
  });
  return parts.join(separator);
}

/**
 * `_format_output(raw)`: pod JSON output turned into markdown for the
 * frontend; plain text comes back as it was. A field the original returned
 * as-is (`review`, `summary`) is returned as-is here too, whatever its type.
 */
export function formatOutput(raw: string): string {
  let data: unknown;
  try {
    data = pyJsonLoads(raw);
  } catch {
    return raw;
  }
  if (!isPlainObject(data)) return raw;

  if ('error' in data && Object.keys(data).length <= 2) return `**Error:** ${pyStr(data.error)}`;

  // trend-watcher: an "analysis" field with markdown
  if ('analysis' in data) {
    const parts: unknown[] = [data.analysis];
    const meta: string[] = [];
    if (pyTruthy(data.trends_identified)) meta.push(`**Trends identified:** ${pyStr(data.trends_identified)}`);
    if (pyTruthy(data.news_sources)) meta.push(`**News sources consulted:** ${pyStr(data.news_sources)}`);
    if (pyTruthy(data.historical_context_used)) {
      meta.push(`**Historical context used:** ${pyStr(data.historical_context_used)}`);
    }
    if (meta.length) parts.push(`\n---\n${meta.join(' · ')}`);
    return joinStrings(parts, '\n');
  }

  // research-agent / competitive-intel: a "findings" list
  if ('findings' in data && Array.isArray(data.findings)) {
    const parts: unknown[] = [];
    for (const finding of data.findings) {
      if (!isPlainObject(finding)) continue;
      const source = pyGet(finding, 'source', '');
      const content = pyGet(finding, 'content', '');
      if (finding.type === 'research_summary') parts.push(content);
      else if (pyTruthy(content)) {
        const label = pyTruthy(source) ? titleKey(String(source)) : 'Finding';
        parts.push(`### ${label}\n\n${pyStr(content)}`);
      }
    }
    const sources = pyGet(data, 'sources', []);
    if (Array.isArray(sources) && sources.length) {
      const valid = sources.filter(
        (s): s is Record<string, unknown> => isPlainObject(s) && pyTruthy(s.url) && pyTruthy(s.title),
      );
      if (valid.length) {
        parts.push('\n---\n### Sources\n');
        for (const s of valid) parts.push(`- [${pyStr(s.title)}](${pyStr(s.url)})`);
      }
    }
    if (pyTruthy(data.prior_knowledge_used)) parts.push(`\n*Prior knowledge nodes used: ${pyStr(data.prior_knowledge_used)}*`);
    return parts.length ? joinStrings(parts, '\n\n') : raw;
  }

  if ('review' in data) return data.review as string;
  if ('summary' in data) return data.summary as string;

  for (const key of ['content', 'article', 'text', 'output', 'result']) {
    const value = data[key];
    if (typeof value === 'string' && pyLen(value) > 50) return value;
  }

  // Debate/ADR output: the raw JSON, for the frontend to render.
  if ('adr' in data && ('transcript' in data || 'decision' in data)) return raw;

  // Unknown shape: key/value pairs as markdown.
  const parts: string[] = [];
  for (const [key, value] of Object.entries(data)) {
    if (typeof value === 'string' && pyLen(value) > 100) parts.push(`### ${titleKey(key)}\n\n${value}`);
    else if (
      typeof value === 'string' ||
      typeof value === 'number' ||
      typeof value === 'bigint' ||
      typeof value === 'boolean' ||
      value instanceof PyFloat
    ) {
      parts.push(`**${titleKey(key)}:** ${pyStr(value)}`);
    }
  }
  return parts.length ? parts.join('\n\n') : raw;
}

/** `_format_team_output(results, sub_tasks)`: one section per agent, separated by rules. */
export function formatTeamOutput(results: Record<string, unknown>, subTasks: unknown[]): string {
  const taskMap = new Map<unknown, Record<string, unknown>>();
  for (const st of subTasks) if (isPlainObject(st)) taskMap.set(st.id ?? '', st);
  const parts: string[] = [];
  for (const [taskId, rawOutput] of Object.entries(results)) {
    const st = taskMap.get(taskId) ?? {};
    const handle = 'agent_handle' in st ? st.agent_handle : taskId;
    const action = st.action ?? '';
    let header = `## ${pyStr(handle)}`;
    if (action) header += `\n*${pyHead(String(action), 120)}*`;
    const formatted = typeof rawOutput === 'string' ? formatOutput(rawOutput) : pyStr(rawOutput);
    parts.push(`${header}\n\n${formatted}`);
  }
  return parts.join('\n\n---\n\n');
}
