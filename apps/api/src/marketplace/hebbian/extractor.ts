import { pySplit, ValueError } from '@/marketplace/common/py';
import type { KnowledgeGraph } from '@/marketplace/hebbian/knowledge-graph';
import type { KnowledgeLoader } from '@/marketplace/hebbian/loader';
import { tfidfMostSimilar } from '@/marketplace/hebbian/similarity';

/**
 * LLM-driven fact extraction with TF-IDF de-duplication. Port of
 * `research_agent.hebbian.extractor`.
 * EXPERIMENTAL: see the note in `knowledge-graph.ts`.
 */
export type LlmFn = (prompt: string) => Promise<string>;

export function extractionPrompt(existingSummaries: string, question: string, answer: string): string {
  return `You just answered a question using knowledge from a graph database.
Your task: identify NEW atomic facts from your answer that are NOT
already covered by the existing knowledge nodes listed below.

## Existing knowledge (already in graph):
${existingSummaries}

## Question asked:
${question}

## Answer produced:
${answer}

## Instructions:
Extract 0-3 new atomic facts from the answer that add knowledge NOT
already captured above. Each fact should be a single concept.

If the answer only restates existing knowledge, return an empty list.

Return ONLY valid JSON (no markdown fences):
[
  {
    "id": "snake_case_id",
    "label": "Short Title",
    "content": "The atomic fact in 1-3 sentences.",
    "summary": "Ultra-short summary (under 10 words)",
    "node_type": "fact",
    "importance": 0.5,
    "edges": [["RELATED_TO", "existing_node_id"]]
  }
]

Return [] if no genuinely new knowledge was produced.`;
}

type Extraction = Record<string, unknown>;

/** Python `float(x)`: raises ValueError instead of yielding NaN. */
function pyFloat(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'boolean') return value ? 1 : 0;
  const text = typeof value === 'string' ? value.trim() : '';
  const parsed = Number(text);
  if (!text || Number.isNaN(parsed)) throw new ValueError(`could not convert string to float: '${String(value)}'`);
  return parsed;
}

export class KnowledgeExtractor {
  private corpusCache: Map<string, string> | null = null;
  private corpusNodeCount = 0;

  constructor(
    readonly graph: KnowledgeGraph,
    readonly loader: KnowledgeLoader,
    readonly llmFn: LlmFn,
    readonly domainDefault = 'Learned',
    readonly dedupThreshold = 0.7,
  ) {}

  async extract(question: string, answer: string, pulledNodeIds: string[], domain: string | null = null): Promise<string[]> {
    const prompt = extractionPrompt(this.buildExistingSummary(pulledNodeIds), question, answer);
    const extractions = KnowledgeExtractor.parseResponse(await this.llmFn(prompt));
    if (!extractions.length) return [];
    const targetDomain = domain || this.domainDefault;
    const newIds: string[] = [];

    for (const entry of extractions) {
      const nodeId = typeof entry.id === 'string' ? entry.id : entry.id ? String(entry.id) : '';
      if (!nodeId || this.graph.nodes.has(nodeId)) continue;
      const candidateText = KnowledgeExtractor.nodeText(entry);
      if (this.findSemanticDuplicate(candidateText)) continue;

      const edges: [string, string][] = [];
      for (const def of Array.isArray(entry.edges) ? entry.edges : []) {
        if (Array.isArray(def) && def.length === 2) {
          const [rel, target] = def as [unknown, unknown];
          if (typeof target === 'string' && this.graph.nodes.has(target)) edges.push([String(rel), target]);
        }
      }
      const lower = candidateText.toLowerCase();
      const connected = new Set(edges.map((e) => e[1]));
      for (const pulledId of pulledNodeIds) {
        if (connected.has(pulledId) || pulledId === nodeId) continue;
        const pulled = this.graph.getNode(pulledId);
        if (!pulled) continue;
        const label = pulled.label.toLowerCase();
        if (lower.includes(label) || pySplit(label).some((w) => w.length > 3 && lower.includes(w))) {
          edges.push(['RELATED_TO', pulledId]);
        }
      }

      const label = entry.label ?? nodeId;
      this.loader.addNode(this.graph, nodeId, String(label), String(entry.content ?? ''), targetDomain, {
        nodeType: String(entry.node_type ?? 'fact'),
        summary: String(entry.summary ?? label),
        importance: pyFloat(entry.importance ?? 0.5),
        edges: edges.length ? edges : null,
      });
      newIds.push(nodeId);
      this.corpusCache = null;
    }
    return newIds;
  }

  private buildExistingSummary(nodeIds: string[]): string {
    const lines: string[] = [];
    for (const id of nodeIds) {
      const node = this.graph.getNode(id);
      if (node) lines.push(`- [${id}] ${node.summary || node.label}`);
    }
    return lines.length ? lines.join('\n') : '(no existing nodes)';
  }

  static parseResponse(raw: string): Extraction[] {
    const cleaned = raw
      .trim()
      .replace(/^```(?:json)?\s*/, '')
      .replace(/\s*```$/, '')
      .trim();
    let parsed: unknown;
    try {
      parsed = JSON.parse(cleaned);
    } catch {
      return [];
    }
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (e): e is Extraction => !!e && typeof e === 'object' && !Array.isArray(e) && 'id' in e && 'content' in e,
    );
  }

  static nodeText(entry: Extraction): string {
    return `${String(entry.summary ?? '')} ${String(entry.content ?? '')}`;
  }

  private getCorpus(): Map<string, string> {
    if (this.corpusCache && this.corpusNodeCount === this.graph.nodes.size) return this.corpusCache;
    const corpus = new Map<string, string>();
    for (const [id, node] of this.graph.nodes) corpus.set(id, `${node.summary} ${node.content}`);
    this.corpusCache = corpus;
    this.corpusNodeCount = this.graph.nodes.size;
    return corpus;
  }

  private findSemanticDuplicate(candidateText: string): string | null {
    if (!this.graph.nodes.size) return null;
    const results = tfidfMostSimilar(candidateText, this.getCorpus(), 1);
    const best = results[0];
    return best && best[1] >= this.dedupThreshold ? best[0] : null;
  }
}
