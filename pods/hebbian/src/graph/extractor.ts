import { type KnowledgeGraph } from '@/graph/knowledge-graph';
import { KnowledgeLoader } from '@/graph/loader';
import { tfidfMostSimilar } from '@/graph/similarity';
import {
  assertHashable,
  isDict,
  pyFloat,
  pyGet,
  pyIter,
  pyLen,
  pySplitWhitespace,
  pyStr,
  pyStrip,
  pyTruthy,
  type Dict,
} from '@/py';

export type LlmFn = (prompt: string) => Promise<string>;

/** Kept verbatim from `hebbian/extractor.py`. */
export function buildExtractionPrompt(existingSummaries: string, question: unknown, answer: unknown): string {
  return `You just answered a question using knowledge from a graph database.
Your task: identify NEW atomic facts from your answer that are NOT
already covered by the existing knowledge nodes listed below.

## Existing knowledge (already in graph):
${existingSummaries}

## Question asked:
${pyStr(question)}

## Answer produced:
${pyStr(answer)}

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

export interface KnowledgeExtractorOptions {
  domainDefault?: string;
  dedupThreshold?: number;
}

export class KnowledgeExtractor {
  domainDefault: string;
  dedupThreshold: number;
  private corpusCache: Map<string, string> | null = null;
  private corpusNodeCount = 0;

  constructor(
    public graph: KnowledgeGraph,
    public loader: KnowledgeLoader,
    public llmFn: LlmFn,
    options: KnowledgeExtractorOptions = {},
  ) {
    this.domainDefault = options.domainDefault ?? 'Learned';
    this.dedupThreshold = options.dedupThreshold ?? 0.7;
  }

  async extract(question: unknown, answer: unknown, pulledNodeIds: unknown, domain: string | null = null): Promise<string[]> {
    const pulled = pyIter(pulledNodeIds) as string[];
    const existingSummaries = this.buildExistingSummary(pulled);
    const prompt = buildExtractionPrompt(existingSummaries, question, answer);

    const rawResponse = await this.llmFn(prompt);
    const extractions = KnowledgeExtractor.parseResponse(rawResponse);
    if (extractions.length === 0) return [];

    const targetDomain = domain || this.domainDefault;
    const newIds: string[] = [];

    for (const entry of extractions) {
      const nodeId = pyGet(entry, 'id', '') as string;
      if (!pyTruthy(nodeId)) continue;
      assertHashable(nodeId);
      if (this.graph.nodes.has(nodeId)) continue;

      const candidateText = KnowledgeExtractor.nodeText(entry);
      if (this.findSemanticDuplicate(candidateText) !== null) continue;

      const edges: Array<[unknown, string]> = [];
      for (const edgeDef of pyIter(pyGet(entry, 'edges', []))) {
        if (Array.isArray(edgeDef) && edgeDef.length === 2) {
          const [relation, targetId] = edgeDef as [unknown, unknown];
          assertHashable(targetId);
          if (typeof targetId === 'string' && this.graph.nodes.has(targetId)) edges.push([relation, targetId]);
        }
      }

      const candidateLower = candidateText.toLowerCase();
      const connectedTargets = new Set(edges.map((edge) => edge[1]));
      for (const pulledId of pulled) {
        assertHashable(pulledId);
        if (connectedTargets.has(pulledId) || pulledId === nodeId) continue;
        const pulledNode = this.graph.getNode(pulledId);
        if (!pulledNode) continue;
        const label = pulledNode.label.toLowerCase();
        if (candidateLower.includes(label) || pySplitWhitespace(label).some((word) => pyLen(word) > 3 && candidateLower.includes(word))) {
          edges.push(['RELATED_TO', pulledId]);
        }
      }

      const label = pyGet(entry, 'label', nodeId) as string;
      KnowledgeLoader.addNode(this.graph, nodeId, label, pyGet(entry, 'content', '') as string, targetDomain, {
        nodeType: pyGet(entry, 'node_type', 'fact') as string,
        summary: pyGet(entry, 'summary', label) as string,
        importance: pyFloat(pyGet(entry, 'importance', 0.5)),
        edges: edges.length > 0 ? edges : null,
      });
      newIds.push(nodeId);
      this.corpusCache = null;
    }

    return newIds;
  }

  private buildExistingSummary(nodeIds: unknown[]): string {
    const lines: string[] = [];
    for (const id of nodeIds) {
      assertHashable(id);
      const node = this.graph.getNode(id as string);
      if (node) lines.push(`- [${pyStr(id)}] ${pyStr(pyTruthy(node.summary) ? node.summary : node.label)}`);
    }
    return lines.length > 0 ? lines.join('\n') : '(no existing nodes)';
  }

  static parseResponse(raw: string): Dict[] {
    let cleaned = pyStrip(raw);
    cleaned = cleaned.replace(/^```(?:json)?\s*/, '');
    cleaned = cleaned.replace(/\s*```$/, '');
    cleaned = pyStrip(cleaned);

    let parsed: unknown;
    try {
      parsed = JSON.parse(cleaned);
    } catch {
      return [];
    }
    if (!Array.isArray(parsed)) return [];

    const valid: Dict[] = [];
    for (const entry of parsed) {
      if (!isDict(entry)) continue;
      if (Object.hasOwn(entry, 'id') && Object.hasOwn(entry, 'content')) valid.push(entry);
    }
    return valid;
  }

  static nodeText(entry: Dict): string {
    return `${pyStr(pyGet(entry, 'summary', ''))} ${pyStr(pyGet(entry, 'content', ''))}`;
  }

  /** Cached corpus, rebuilt only when the node count changes. */
  private getCorpus(): Map<string, string> {
    if (this.corpusCache !== null && this.corpusNodeCount === this.graph.nodes.size) return this.corpusCache;
    const corpus = new Map<string, string>();
    for (const [id, node] of this.graph.nodes) corpus.set(id, `${pyStr(node.summary)} ${pyStr(node.content)}`);
    this.corpusCache = corpus;
    this.corpusNodeCount = this.graph.nodes.size;
    return corpus;
  }

  private findSemanticDuplicate(candidateText: string): string | null {
    if (this.graph.nodes.size === 0) return null;
    const results = tfidfMostSimilar(candidateText, this.getCorpus(), 1);
    if (results.length > 0 && results[0][1] >= this.dedupThreshold) return results[0][0];
    return null;
  }
}
