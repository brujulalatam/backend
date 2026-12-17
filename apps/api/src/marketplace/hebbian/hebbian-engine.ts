import { type GraphEdge, type KnowledgeGraph, RelationType } from '@/marketplace/hebbian/knowledge-graph';

/**
 * Hebbian edge learning (SNAP sigmoidal growth, spacing bonus, forgetting
 * curve, homeostatic "sleep"). Port of `research_agent.hebbian.hebbian_engine`.
 * EXPERIMENTAL: see the note in `knowledge-graph.ts`.
 */
export interface HebbianEngineOptions {
  learningRate?: number;
  decayFactor?: number;
  decayThresholdDays?: number;
  pruneThreshold?: number;
  minWeightForInfluence?: number;
  inDegreeWeightCeiling?: number;
  halfLifeDays?: number;
  maxSpacingBonus?: number;
}

/** Standard normal sample (Box-Muller), for `random.gauss`. */
function gauss(mean: number, std: number): number {
  const u = 1 - Math.random();
  const v = Math.random();
  return mean + std * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

function shuffle<T>(items: T[]): void {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [items[i], items[j]] = [items[j] as T, items[i] as T];
  }
}

function removeItem<T>(list: T[] | undefined, item: T): void {
  if (!list) return;
  const index = list.indexOf(item);
  if (index >= 0) list.splice(index, 1);
}

export class HebbianEdgeEngine {
  readonly learningRate: number;
  readonly decayFactor: number;
  readonly decayThresholdDays: number;
  readonly pruneThreshold: number;
  readonly minWeightForInfluence: number;
  readonly inDegreeWeightCeiling: number;
  readonly halfLifeDays: number;
  readonly maxSpacingBonus: number;

  constructor(
    readonly graph: KnowledgeGraph,
    options: HebbianEngineOptions = {},
  ) {
    this.learningRate = options.learningRate ?? 0.05;
    this.decayFactor = options.decayFactor ?? 0.95;
    this.decayThresholdDays = options.decayThresholdDays ?? 14;
    this.pruneThreshold = options.pruneThreshold ?? 0.05;
    this.minWeightForInfluence = options.minWeightForInfluence ?? 0.6;
    this.inDegreeWeightCeiling = options.inDegreeWeightCeiling ?? 5;
    this.halfLifeDays = options.halfLifeDays ?? 30;
    this.maxSpacingBonus = options.maxSpacingBonus ?? 2;
  }

  private getOrCreateEdge(a: string, b: string): GraphEdge {
    const edges = this.graph.getEdges(a, b);
    if (edges.length) return edges[0] as GraphEdge;
    return this.graph.addEdge(a, b, RelationType.RELATED_TO, { weight: 0.1 });
  }

  private static recordTaskUsage(edge: GraphEdge, taskType: string, success: boolean): void {
    if (!(taskType in edge.success_by_task_type)) edge.success_by_task_type[taskType] = [0, 0];
    const stats = edge.success_by_task_type[taskType] as number[];
    const index = success ? 1 : 0;
    stats[index] = (stats[index] ?? 0) + 1;
  }

  private strengthenEdge(edge: GraphEdge, importanceFactor: number, now: number, taskType: string): void {
    const timeGap = edge.last_strengthened > 0 ? now - edge.last_strengthened : 0;
    const spacingBonus = Math.min(this.maxSpacingBonus, 1 + Math.log(1 + timeGap / 86400));
    const successRate = edge.successful_co_activations / Math.max(1, edge.co_activations);
    const adaptiveLr = this.learningRate * (0.5 + 1.5 * successRate);
    const delta = adaptiveLr * importanceFactor * spacingBonus;
    // SNAP synapse-wise sigmoidal growth: dW = |W|(1 - |W|) delta.
    const w = edge.weight;
    const snapDelta = Math.abs(w) * (1 - Math.abs(w)) * delta;
    edge.successful_co_activations += 1;
    edge.weight = Math.min(1, Math.max(0, edge.weight + snapDelta));
    edge.last_strengthened = now;
    if (!(taskType in edge.success_by_task_type)) edge.success_by_task_type[taskType] = [0, 0];
    const stats = edge.success_by_task_type[taskType] as number[];
    stats[0] = (stats[0] ?? 0) + 1;
    stats[1] = (stats[1] ?? 0) + 1;
  }

  strengthen(nodeIds: string[], taskSuccess: boolean, taskType = 'general'): { pairs_updated: number } {
    const now = Date.now() / 1000;
    let updated = 0;
    for (let i = 0; i < nodeIds.length; i++) {
      for (let j = i + 1; j < nodeIds.length; j++) {
        const a = nodeIds[i] as string;
        const b = nodeIds[j] as string;
        if (!this.graph.nodes.has(a) || !this.graph.nodes.has(b)) continue;
        const edgeAb = this.getOrCreateEdge(a, b);
        edgeAb.co_activations += 1;
        HebbianEdgeEngine.recordTaskUsage(edgeAb, taskType, taskSuccess);
        const reverse = this.graph.getEdges(b, a);
        const edgeBa = reverse[0] ?? null;
        if (edgeBa) {
          edgeBa.co_activations += 1;
          HebbianEdgeEngine.recordTaskUsage(edgeBa, taskType, taskSuccess);
        }
        if (taskSuccess) {
          const importance =
            ((this.graph.nodes.get(a)?.importance ?? 0) + (this.graph.nodes.get(b)?.importance ?? 0)) / 2;
          this.strengthenEdge(edgeAb, importance, now, taskType);
          if (edgeBa) this.strengthenEdge(edgeBa, importance, now, taskType);
        }
        updated += 1;
      }
    }
    return { pairs_updated: updated };
  }

  /** Homeostatic renormalisation toward `wTarget`; important edges resist it. */
  sleep(lam = 0.9, wTarget = 0.1, noiseStd = 0): { edges_touched: number; lambda: number; w_target: number } {
    let touched = 0;
    const now = Date.now() / 1000;
    for (const edge of this.graph.edges) {
      const w = edge.weight;
      if (w <= 0 || wTarget <= 0) continue;
      const ageHours = Math.max(0, now - edge.last_strengthened) / 3600;
      const recency = 1 / (1 + ageHours);
      const useFactor = Math.min(1, edge.successful_co_activations / 10);
      const importance = 0.5 * recency + 0.5 * useFactor;
      const lamEff = lam + (1 - lam) * importance;
      let newW = wTarget * (w / wTarget) ** lamEff;
      if (noiseStd > 0) newW += gauss(0, noiseStd);
      edge.weight = Math.min(1, Math.max(0, newW));
      edge.last_decayed = now;
      touched += 1;
    }
    return { edges_touched: touched, lambda: lam, w_target: wTarget };
  }

  /** Forgetting curve past the grace period, flattening for old survivors. */
  decayAll(): { edges_decayed: number } {
    const now = Date.now() / 1000;
    const thresholdSeconds = this.decayThresholdDays * 86400;
    let decayed = 0;
    for (const edge of this.graph.edges) {
      const lastActive = edge.last_strengthened > 0 ? edge.last_strengthened : edge.last_decayed > 0 ? edge.last_decayed : 0;
      const age = lastActive > 0 ? now - lastActive : Number.POSITIVE_INFINITY;
      if (age > thresholdSeconds) {
        const pastGraceDays = (age - thresholdSeconds) / 86400;
        const stabilization = 1 - Math.exp(-pastGraceDays / this.halfLifeDays);
        const factor = this.decayFactor + (1 - this.decayFactor) * stabilization;
        edge.weight = Math.max(0, edge.weight * factor);
        edge.last_decayed = now;
        decayed += 1;
      }
    }
    return { edges_decayed: decayed };
  }

  prune(): number {
    const toRemove = this.graph.edges.filter((e) => e.weight < this.pruneThreshold);
    for (const edge of toRemove) {
      removeItem(this.graph.edges, edge);
      removeItem(this.graph.outgoing_edges.get(edge.source_id), edge);
      removeItem(this.graph.incoming_edges.get(edge.target_id), edge);
      removeItem(this.graph.edges_by_type.get(edge.relation_type), edge);
    }
    this.graph.edge_count = this.graph.edges.length;
    return toRemove.length;
  }

  enforceInDegreeCeiling(): void {
    for (const nodeId of this.graph.nodes.keys()) {
      const incoming = this.graph.incoming_edges.get(nodeId) ?? [];
      const total = incoming.reduce((s, e) => s + e.weight, 0);
      if (total > this.inDegreeWeightCeiling && incoming.length) {
        const scale = this.inDegreeWeightCeiling / total;
        for (const e of incoming) e.weight = Math.max(0, Math.min(1, e.weight * scale));
      }
    }
  }

  getExplorationCandidates(activeIds: string[], n = 2): string[] {
    const candidates: string[] = [];
    for (const nodeId of activeIds) {
      for (const edge of this.graph.outgoing_edges.get(nodeId) ?? []) {
        if (edge.weight < this.minWeightForInfluence) {
          const target = edge.target_id;
          if (!activeIds.includes(target) && !candidates.includes(target)) candidates.push(target);
        }
      }
    }
    shuffle(candidates);
    return candidates.slice(0, n);
  }
}
