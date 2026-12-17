import type { HebbianEdgeEngine } from '@/marketplace/hebbian/hebbian-engine';
import type { KnowledgeGraph } from '@/marketplace/hebbian/knowledge-graph';
import { embeddingMostSimilar, tfidfMostSimilar } from '@/marketplace/hebbian/similarity';
import { codePointLength, type WorkingMemoryBuffer } from '@/marketplace/hebbian/working-memory';

/**
 * Retrieval gate: TF-IDF (optionally blended with embeddings) plus a
 * continuous Hebbian boost from seed neighbours, ranked and token-budgeted.
 * Port of `research_agent.hebbian.retrieval_gate`.
 * EXPERIMENTAL: see the note in `knowledge-graph.ts`.
 *
 * The server never configured an embedding provider, so only the interface
 * is kept: a synchronous `embed` for whoever wires one in.
 */
export interface EmbeddingProvider {
  embed(text: string, forQuery: boolean): Float32Array;
}

export interface DagNode {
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

export class RetrievalGate {
  readonly minHebbianWeight: number;
  readonly minSuccessfulCoactivations: number;
  readonly maxPullTokens: number;
  readonly contentFallbackK: number;
  readonly stalenessPenalty: number;
  readonly hebbianBoostAlpha: number;
  readonly maxHebbianOnly: number;
  readonly minHebbianBoost: number;
  readonly embeddingProvider: EmbeddingProvider | null;
  readonly tfidfWeight: number;
  readonly minEmbeddingScore: number;
  readonly minRetrievalScore: number;

  constructor(
    readonly graph: KnowledgeGraph,
    readonly buffer: WorkingMemoryBuffer,
    readonly hebbianEngine: HebbianEdgeEngine,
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

  gate(dagNode: DagNode, contextText = ''): string[] {
    const candidates = new Set<string>();
    for (const id of dagNode.inputs) if (this.graph.nodes.has(id)) candidates.add(id);
    if (contextText) for (const id of this.seedFromContext(contextText, 5)) candidates.add(id);
    for (const activeId of this.buffer.active_nodes) {
      for (const edge of this.graph.getStrongEdges(activeId, this.minHebbianWeight)) {
        if (edge.successful_co_activations >= this.minSuccessfulCoactivations && this.graph.nodes.has(edge.target_id)) {
          candidates.add(edge.target_id);
        }
      }
    }
    for (const id of this.hebbianEngine.getExplorationCandidates([...this.buffer.active_nodes], 1)) candidates.add(id);
    if (candidates.size < 2) for (const id of this.contentFallback(dagNode.description)) candidates.add(id);
    return this.rankAndBudget(candidates);
  }

  /** Blend TF-IDF with embedding scores when a provider is configured. */
  private blend(text: string, corpus: Map<string, string>, tfidfScores: Map<string, number>, topK: number) {
    if (!this.embeddingProvider) return null;
    const nodeEmbeddings = new Map<string, Float32Array>();
    for (const [id, node] of this.graph.nodes) if (corpus.has(id) && node.embedding) nodeEmbeddings.set(id, node.embedding);
    if (!nodeEmbeddings.size) return null;
    const query = this.embeddingProvider.embed(text, true);
    const embScores = new Map(
      embeddingMostSimilar(query, nodeEmbeddings, topK).filter(([, s]) => s >= this.minEmbeddingScore),
    );
    const blended = new Map<string, number>();
    for (const id of new Set([...tfidfScores.keys(), ...embScores.keys()])) {
      const t = tfidfScores.get(id) ?? 0;
      const e = embScores.get(id) ?? 0;
      if (t < 0.05 && e < this.minRetrievalScore) continue;
      blended.set(id, this.tfidfWeight * t + (1 - this.tfidfWeight) * e);
    }
    return blended;
  }

  /** Seed nodes from free text: TF-IDF plus a continuous Hebbian boost. */
  seedFromContext(text: string, topK = 5, primes: Map<string, number> | null = null): string[] {
    const corpus = new Map<string, string>();
    for (const [id, node] of this.graph.nodes) {
      const doc = `${node.label} ${node.summary} ${node.content}`;
      if (node.node_type !== 'episode' && doc.trim()) corpus.set(id, doc);
    }
    if (!corpus.size) return [];

    let scores = new Map(tfidfMostSimilar(text, corpus, topK).filter(([, s]) => s > 0));
    scores = this.blend(text, corpus, scores, topK) ?? scores;

    const boost = new Map<string, number>();
    const maxPath = new Map<string, number>();
    for (const [seedId, seedScore] of scores) {
      for (const edge of this.graph.outgoing_edges.get(seedId) ?? []) {
        if (!this.graph.nodes.has(edge.target_id)) continue;
        const value = seedScore * edge.weight * Math.log1p(edge.successful_co_activations);
        boost.set(edge.target_id, (boost.get(edge.target_id) ?? 0) + value);
        maxPath.set(edge.target_id, Math.max(maxPath.get(edge.target_id) ?? 0, value));
      }
    }

    const combined = new Map<string, number>();
    for (const [id, score] of scores) combined.set(id, score + this.hebbianBoostAlpha * (boost.get(id) ?? 0));
    const hebbianOnly: [string, number][] = [];
    for (const [id, value] of boost) {
      if (!scores.has(id) && (maxPath.get(id) ?? 0) >= this.minHebbianBoost) {
        hebbianOnly.push([id, this.hebbianBoostAlpha * value]);
      }
    }
    hebbianOnly.sort((a, b) => b[1] - a[1]);
    for (const [id, score] of hebbianOnly.slice(0, this.maxHebbianOnly)) combined.set(id, score);
    if (primes) for (const [id, value] of primes) combined.set(id, (combined.get(id) ?? 0) + value);

    return this.rankAndBudget(new Set(combined.keys()), combined);
  }

  private contentFallback(description: string): Set<string> {
    const corpus = new Map<string, string>();
    for (const [id, node] of this.graph.nodes) {
      if (!this.buffer.active_nodes.includes(id)) corpus.set(id, `${node.summary} ${node.content}`);
    }
    if (!corpus.size) return new Set();
    const scores = new Map(tfidfMostSimilar(description, corpus, this.contentFallbackK).filter(([, s]) => s > 0.1));
    const blended = this.blend(description, corpus, scores, this.contentFallbackK);
    if (blended) return new Set([...blended].filter(([, s]) => s > 0.1).map(([id]) => id));
    return new Set(scores.keys());
  }

  private rankAndBudget(candidateIds: Set<string>, scoreOverride: Map<string, number> | null = null): string[] {
    const now = Date.now() / 1000;
    const scored: [string, number][] = [];
    for (const id of candidateIds) {
      const node = this.graph.getNode(id);
      if (!node) continue;
      let importance = node.importance;
      if (node.valid_until > 0 && node.valid_until < now) importance *= this.stalenessPenalty;
      const override = scoreOverride?.get(id);
      scored.push([id, override !== undefined ? override * importance : importance]);
    }
    scored.sort((a, b) => b[1] - a[1]);
    const result: string[] = [];
    let total = 0;
    for (const [id] of scored) {
      const node = this.graph.getNode(id);
      if (!node) continue;
      const estimate = Math.max(1, Math.floor(codePointLength(node.content || node.summary || node.label) / 4));
      if (total + estimate > this.maxPullTokens) break;
      result.push(id);
      total += estimate;
    }
    return result;
  }
}
