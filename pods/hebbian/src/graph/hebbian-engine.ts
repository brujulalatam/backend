import { type GraphEdge, type KnowledgeGraph, RelationType, removeOnce } from '@/graph/knowledge-graph';
import { assertHashable, pyGauss, pyMax, pyMin, pyShuffle, pySum, pyTime } from '@/py';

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

export class HebbianEdgeEngine {
  learningRate: number;
  decayFactor: number;
  decayThresholdDays: number;
  pruneThreshold: number;
  minWeightForInfluence: number;
  inDegreeWeightCeiling: number;
  halfLifeDays: number;
  maxSpacingBonus: number;

  constructor(
    public graph: KnowledgeGraph,
    options: HebbianEngineOptions = {},
  ) {
    this.learningRate = options.learningRate ?? 0.05;
    this.decayFactor = options.decayFactor ?? 0.95;
    this.decayThresholdDays = options.decayThresholdDays ?? 14;
    this.pruneThreshold = options.pruneThreshold ?? 0.05;
    this.minWeightForInfluence = options.minWeightForInfluence ?? 0.6;
    this.inDegreeWeightCeiling = options.inDegreeWeightCeiling ?? 5.0;
    this.halfLifeDays = options.halfLifeDays ?? 30.0;
    this.maxSpacingBonus = options.maxSpacingBonus ?? 2.0;
  }

  private getOrCreateEdge(a: string, b: string): GraphEdge {
    const edges = this.graph.getEdges(a, b);
    if (edges.length > 0) return edges[0];
    return this.graph.addEdge(a, b, RelationType.RELATED_TO, { weight: 0.1 });
  }

  private static recordTaskUsage(edge: GraphEdge, taskType: string, success: boolean): void {
    if (!Object.hasOwn(edge.successByTaskType, taskType)) edge.successByTaskType[taskType] = [0, 0];
    edge.successByTaskType[taskType][success ? 1 : 0] += 1;
  }

  strengthenEdge(edge: GraphEdge, importanceFactor: number, now: number, taskType: string): void {
    const timeGap = edge.lastStrengthened > 0 ? now - edge.lastStrengthened : 0;
    const spacingBonus = pyMin(this.maxSpacingBonus, 1.0 + Math.log(1 + timeGap / 86400));
    const successRate = edge.successfulCoActivations / pyMax(1, edge.coActivations);
    const adaptiveLr = this.learningRate * (0.5 + 1.5 * successRate);
    const delta = adaptiveLr * importanceFactor * spacingBonus;

    // SNAP synapse-wise sigmoidal growth (Xu et al. 2410.15318):
    // dW = |W| * (1 - |W|) * delta. Plateaus at 0 and 1, most plastic mid-range,
    // so noisy late-cycle strengthens can't pile on top of a saturated edge.
    const w = edge.weight;
    const snapDelta = Math.abs(w) * (1.0 - Math.abs(w)) * delta;

    edge.successfulCoActivations += 1;
    edge.weight = pyMin(1.0, pyMax(0.0, edge.weight + snapDelta));
    edge.lastStrengthened = now;

    if (!Object.hasOwn(edge.successByTaskType, taskType)) edge.successByTaskType[taskType] = [0, 0];
    const stats = edge.successByTaskType[taskType];
    stats[0] += 1;
    stats[1] += 1;
  }

  strengthen(nodeIds: string[], taskSuccess: boolean, taskType = 'general'): { pairs_updated: number } {
    const now = pyTime();
    let updated = 0;
    for (let i = 0; i < nodeIds.length; i++) {
      for (let j = i + 1; j < nodeIds.length; j++) {
        const a = nodeIds[i];
        const b = nodeIds[j];
        assertHashable(a);
        assertHashable(b);
        if (!this.graph.nodes.has(a) || !this.graph.nodes.has(b)) continue;

        const edgeAb = this.getOrCreateEdge(a, b);
        edgeAb.coActivations += 1;
        HebbianEdgeEngine.recordTaskUsage(edgeAb, taskType, taskSuccess);

        const reverseEdges = this.graph.getEdges(b, a);
        const edgeBa = reverseEdges.length > 0 ? reverseEdges[0] : null;
        if (edgeBa) {
          edgeBa.coActivations += 1;
          HebbianEdgeEngine.recordTaskUsage(edgeBa, taskType, taskSuccess);
        }

        if (taskSuccess) {
          const importanceA = (this.graph.nodes.get(a) as { importance: number }).importance;
          const importanceB = (this.graph.nodes.get(b) as { importance: number }).importance;
          const importanceFactor = (importanceA + importanceB) / 2;

          this.strengthenEdge(edgeAb, importanceFactor, now, taskType);
          if (edgeBa) this.strengthenEdge(edgeBa, importanceFactor, now, taskType);
        }

        updated += 1;
      }
    }
    return { pairs_updated: updated };
  }

  /**
   * Periodic homeostatic renormalization (Massey et al. 2601.08447, SHY).
   *
   * Power-law pull toward `wTarget`: w <- wTarget * (w / wTarget) ** lamEffective. For w > wTarget with
   * 0 < lam < 1 this shrinks weights toward the target; below the target it pushes them up. Edges that are
   * fresh and frequently successful resist decay more, so learned structure survives while noise erodes.
   */
  sleep(lam = 0.9, wTarget = 0.1, noiseStd = 0.0): { edges_touched: number; lambda: number; w_target: number } {
    let touched = 0;
    const now = pyTime();
    for (const edge of this.graph.edges) {
      const w = edge.weight;
      if (w <= 0 || wTarget <= 0) continue;
      const ageHours = pyMax(0.0, now - edge.lastStrengthened) / 3600.0;
      const recency = 1.0 / (1.0 + ageHours);
      const useFactor = pyMin(1.0, edge.successfulCoActivations / 10.0);
      const importance = 0.5 * recency + 0.5 * useFactor;
      const lamEff = lam + (1.0 - lam) * importance;
      let newW = wTarget * (w / wTarget) ** lamEff;
      if (noiseStd > 0) newW += pyGauss(0, noiseStd);
      edge.weight = pyMin(1.0, pyMax(0.0, newW));
      edge.lastDecayed = now;
      touched += 1;
    }
    return { edges_touched: touched, lambda: lam, w_target: wTarget };
  }

  /**
   * Decays edges with a forgetting curve: edges past the grace period decay quickly at first and stabilise
   * as they survive. The effective factor moves from `decayFactor` toward 1.0 for old survivors.
   */
  decayAll(): { edges_decayed: number } {
    const now = pyTime();
    const thresholdSeconds = this.decayThresholdDays * 86400;
    let decayed = 0;
    for (const edge of this.graph.edges) {
      const lastActive = edge.lastStrengthened > 0 ? edge.lastStrengthened : edge.lastDecayed > 0 ? edge.lastDecayed : 0;
      const age = lastActive > 0 ? now - lastActive : Infinity;
      if (age > thresholdSeconds) {
        const agePastGraceDays = (age - thresholdSeconds) / 86400;
        const stabilization = 1.0 - Math.exp(-agePastGraceDays / this.halfLifeDays);
        const effectiveFactor = this.decayFactor + (1.0 - this.decayFactor) * stabilization;
        edge.weight = pyMax(0.0, edge.weight * effectiveFactor);
        edge.lastDecayed = now;
        decayed += 1;
      }
    }
    return { edges_decayed: decayed };
  }

  prune(): number {
    const toRemove = this.graph.edges.filter((edge) => edge.weight < this.pruneThreshold);
    for (const edge of toRemove) {
      removeOnce(this.graph.edges, edge);
      removeOnce(this.graph.outgoingEdges.get(edge.sourceId), edge);
      removeOnce(this.graph.incomingEdges.get(edge.targetId), edge);
      removeOnce(this.graph.edgesByType.get(edge.relationType), edge);
    }
    this.graph.edgeCount = this.graph.edges.length;
    return toRemove.length;
  }

  enforceInDegreeCeiling(): void {
    for (const nodeId of this.graph.nodes.keys()) {
      const incoming = this.graph.incomingEdges.get(nodeId) ?? [];
      const total = pySum(incoming.map((edge) => edge.weight));
      if (total > this.inDegreeWeightCeiling && incoming.length > 0) {
        const scale = this.inDegreeWeightCeiling / total;
        for (const edge of incoming) edge.weight = pyMax(0.0, pyMin(1.0, edge.weight * scale));
      }
    }
  }

  getExplorationCandidates(activeIds: string[], n = 2): string[] {
    const candidates: string[] = [];
    for (const nodeId of activeIds) {
      for (const edge of this.graph.outgoingEdges.get(nodeId) ?? []) {
        if (edge.weight < this.minWeightForInfluence) {
          const target = edge.targetId;
          if (!activeIds.includes(target) && !candidates.includes(target)) candidates.push(target);
        }
      }
    }
    pyShuffle(candidates);
    return candidates.slice(0, n);
  }
}
