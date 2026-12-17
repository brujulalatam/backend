import { type HebbianEdgeEngine } from '@/graph/hebbian-engine';
import { type Embedding, type GraphNode, type KnowledgeGraph } from '@/graph/knowledge-graph';
import { embeddingMostSimilar, tfidfMostSimilar } from '@/graph/similarity';
import { estimateTextTokens, nodeText, type WorkingMemoryBuffer } from '@/graph/working-memory';
import { pyStr, pyStrip, pyTime } from '@/py';

/** Embedding provider contract (`hebbian/embeddings.py` EmbeddingProvider). */
export interface EmbeddingProvider {
  embed(text: string, options?: { forQuery?: boolean }): Embedding;
  embedBatch(texts: string[], options?: { forQuery?: boolean }): Embedding[];
  readonly dim: number;
}

/** The parts of a DAG node the gate reads. */
export interface DagNodeLike {
  inputs: string[];
  description: string;
}

export interface RetrievalGateOptions {
  minHebbianWeight?: number;
  minSuccessfulCoactivations?: number;
  maxPullTokens?: number;
  contentFallbackK?: number;
  stalenessPenalty?: number;
  hebbianBoostAlpha?: number;
  maxHebbianOnly?: number;
  minHebbianBoost?: number;
  embeddingProvider?: EmbeddingProvider | null;
  tfidfWeight?: number;
  minEmbeddingScore?: number;
  minRetrievalScore?: number;
  embeddingFallbackK?: number | null;
}

/** `f"{node.label} {node.summary} {node.content}"`. */
function fullText(node: GraphNode): string {
  return `${pyStr(node.label)} ${pyStr(node.summary)} ${pyStr(node.content)}`;
}

export class RetrievalGate {
  minHebbianWeight: number;
  minSuccessfulCoactivations: number;
  maxPullTokens: number;
  contentFallbackK: number;
  stalenessPenalty: number;
  hebbianBoostAlpha: number;
  maxHebbianOnly: number;
  minHebbianBoost: number;
  embeddingProvider: EmbeddingProvider | null;
  tfidfWeight: number;
  minEmbeddingScore: number;
  minRetrievalScore: number;

  constructor(
    public graph: KnowledgeGraph,
    public buffer: WorkingMemoryBuffer,
    public hebbianEngine: HebbianEdgeEngine,
    options: RetrievalGateOptions = {},
  ) {
    this.minHebbianWeight = options.minHebbianWeight ?? 0.6;
    this.minSuccessfulCoactivations = options.minSuccessfulCoactivations ?? 2;
    this.maxPullTokens = options.maxPullTokens ?? 1500;
    this.contentFallbackK = options.embeddingFallbackK || (options.contentFallbackK ?? 3);
    this.stalenessPenalty = options.stalenessPenalty ?? 0.5;
    this.hebbianBoostAlpha = options.hebbianBoostAlpha ?? 0.5;
    this.maxHebbianOnly = options.maxHebbianOnly ?? 3;
    this.minHebbianBoost = options.minHebbianBoost ?? 0.1;
    this.embeddingProvider = options.embeddingProvider ?? null;
    this.tfidfWeight = options.tfidfWeight ?? 0.5;
    this.minEmbeddingScore = options.minEmbeddingScore ?? 0.3;
    this.minRetrievalScore = options.minRetrievalScore ?? 0.35;
  }

  gate(dagNode: DagNodeLike, _context: unknown = null, contextText = ''): string[] {
    const candidates = new Set<string>();

    for (const inputId of dagNode.inputs) {
      if (this.graph.nodes.has(inputId)) candidates.add(inputId);
    }

    if (contextText) {
      for (const id of this.seedFromContext(contextText, 5)) candidates.add(id);
    }

    for (const activeId of this.buffer.activeNodes) {
      for (const edge of this.graph.getStrongEdges(activeId, this.minHebbianWeight)) {
        if (edge.successfulCoActivations >= this.minSuccessfulCoactivations && this.graph.nodes.has(edge.targetId)) {
          candidates.add(edge.targetId);
        }
      }
    }

    for (const id of this.hebbianEngine.getExplorationCandidates([...this.buffer.activeNodes], 1)) candidates.add(id);

    if (candidates.size < 2) {
      for (const id of this.contentFallback(dagNode.description)) candidates.add(id);
    }

    return this.rankAndBudget(candidates);
  }

  /** Blends TF-IDF scores with embedding scores when an embedding provider is configured. */
  private blendWithEmbeddings(
    text: string,
    corpus: Map<string, string>,
    tfidfScores: Map<string, number>,
    topK: number,
  ): Map<string, number> | null {
    if (this.embeddingProvider === null) return null;
    const nodeEmbeddings = new Map<string, Embedding>();
    for (const [id, node] of this.graph.nodes) {
      if (corpus.has(id) && node.embedding !== null) nodeEmbeddings.set(id, node.embedding);
    }
    if (nodeEmbeddings.size === 0) return null;

    const queryEmbedding = this.embeddingProvider.embed(text, { forQuery: true });
    const embeddingScores = new Map<string, number>();
    for (const [id, score] of embeddingMostSimilar(queryEmbedding, nodeEmbeddings, topK)) {
      if (score >= this.minEmbeddingScore) embeddingScores.set(id, score);
    }
    const allIds = new Set([...tfidfScores.keys(), ...embeddingScores.keys()]);
    const blended = new Map<string, number>();
    for (const id of allIds) {
      const tScore = tfidfScores.get(id) ?? 0.0;
      const eScore = embeddingScores.get(id) ?? 0.0;
      if (tScore < 0.05 && eScore < this.minRetrievalScore) continue;
      blended.set(id, this.tfidfWeight * tScore + (1 - this.tfidfWeight) * eScore);
    }
    return blended;
  }

  /**
   * Finds seed nodes from free-text context using TF-IDF plus a Hebbian boost: the context is matched
   * against node content, then a continuous boost from the seeds' neighbours lets learning influence
   * retrieval without a hard threshold.
   */
  seedFromContext(text: unknown, topK: unknown = 5, primes: Map<string, number> | null = null): string[] {
    const corpus = new Map<string, string>();
    for (const [id, node] of this.graph.nodes) {
      const docText = fullText(node);
      if (node.nodeType !== 'episode' && pyStrip(docText)) corpus.set(id, docText);
    }
    if (corpus.size === 0) return [];

    let tfidfScores = new Map<string, number>();
    for (const [id, score] of tfidfMostSimilar(text, corpus, topK)) {
      if (score > 0) tfidfScores.set(id, score);
    }

    const blended = this.blendWithEmbeddings(text as string, corpus, tfidfScores, topK as number);
    if (blended !== null) tfidfScores = blended;

    const hebbianBoost = new Map<string, number>();
    const hebbianMaxPath = new Map<string, number>();
    for (const [seedId, seedTfidf] of tfidfScores) {
      for (const edge of this.graph.outgoingEdges.get(seedId) ?? []) {
        if (!this.graph.nodes.has(edge.targetId)) continue;
        const coActTerm = Math.log1p(edge.successfulCoActivations);
        const boost = seedTfidf * edge.weight * coActTerm;
        hebbianBoost.set(edge.targetId, (hebbianBoost.get(edge.targetId) ?? 0) + boost);
        hebbianMaxPath.set(edge.targetId, Math.max(hebbianMaxPath.get(edge.targetId) ?? 0, boost));
      }
    }

    const combined = new Map<string, number>();
    const hebbianOnly: Array<[string, number]> = [];

    for (const [id, score] of tfidfScores) {
      combined.set(id, score + this.hebbianBoostAlpha * (hebbianBoost.get(id) ?? 0));
    }

    for (const [id, boost] of hebbianBoost) {
      if (!tfidfScores.has(id) && (hebbianMaxPath.get(id) as number) >= this.minHebbianBoost) {
        hebbianOnly.push([id, this.hebbianBoostAlpha * boost]);
      }
    }

    hebbianOnly.sort((a, b) => b[1] - a[1]);
    for (const [id, score] of hebbianOnly.slice(0, this.maxHebbianOnly)) combined.set(id, score);

    if (primes) {
      for (const [id, prime] of primes) combined.set(id, (combined.get(id) ?? 0) + prime);
    }

    return this.rankAndBudget(new Set(combined.keys()), combined);
  }

  /** TF-IDF (plus optional embedding) similarity between a description and the graph's nodes. */
  private contentFallback(description: string): Set<string> {
    const corpus = new Map<string, string>();
    for (const [id, node] of this.graph.nodes) {
      if (!this.buffer.activeNodes.includes(id)) corpus.set(id, `${pyStr(node.summary)} ${pyStr(node.content)}`);
    }
    if (corpus.size === 0) return new Set();

    const tfidfScores = new Map<string, number>();
    for (const [id, score] of tfidfMostSimilar(description, corpus, this.contentFallbackK)) {
      if (score > 0.1) tfidfScores.set(id, score);
    }

    const blended = this.blendWithEmbeddings(description, corpus, tfidfScores, this.contentFallbackK);
    if (blended !== null) {
      return new Set([...blended].filter(([, score]) => score > 0.1).map(([id]) => id));
    }
    return new Set(tfidfScores.keys());
  }

  private rankAndBudget(candidateIds: Set<string>, scoreOverride: Map<string, number> | null = null): string[] {
    const now = pyTime();
    const scored: Array<[string, number]> = [];
    for (const id of candidateIds) {
      const node = this.graph.getNode(id);
      if (!node) continue;
      let effectiveImportance = node.importance;
      if (node.validUntil > 0 && node.validUntil < now) effectiveImportance *= this.stalenessPenalty;
      const rankScore =
        scoreOverride && scoreOverride.has(id) ? (scoreOverride.get(id) as number) * effectiveImportance : effectiveImportance;
      scored.push([id, rankScore]);
    }
    scored.sort((a, b) => b[1] - a[1]);

    const result: string[] = [];
    let totalTokens = 0;
    for (const [id] of scored) {
      const node = this.graph.getNode(id);
      if (!node) continue;
      const tokenEstimate = estimateTextTokens(nodeText(node));
      if (totalTokens + tokenEstimate > this.maxPullTokens) break;
      result.push(id);
      totalTokens += tokenEstimate;
    }
    return result;
  }
}
