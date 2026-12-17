import { compareCodePoints } from '@/marketplace/common/py';
import type { GraphEdge, KnowledgeGraph } from '@/marketplace/hebbian/knowledge-graph';

/**
 * Self-model from graph topology (zero LLM calls). Port of
 * `research_agent.hebbian.introspection`.
 * EXPERIMENTAL: see the note in `knowledge-graph.ts`.
 */
const TASK_PATTERNS: [string, RegExp[]][] = [
  ['comparison', [/\bcompar[ei]/, /\bvs\.?\b/, /\bversus\b/, /\bdifference\b/, /\bbetter\b/, /\bworse\b/, /\btradeoff\b/, /\btrade-off\b/, /\badvantage\b/, /\bdisadvantage\b/, /\bpros?\b.*\bcons?\b/]],
  ['mechanism', [/\bhow does\b/, /\bhow do\b/, /\bwork[s]?\b/, /\bmechanism\b/, /\bunder the hood\b/, /\binternals?\b/, /\bimplement/]],
  ['definition', [/\bwhat is\b/, /\bwhat are\b/, /\bdefin[ei]/, /\bmean[s]?\b/, /\bexplain\b.*\bconcept\b/]],
  ['survey', [/\boverview\b/, /\bsurvey\b/, /\blandscape\b/, /\bstate of\b/, /\bapproaches to\b/, /\bmethods for\b/, /\btechniques\b/]],
  ['application', [/\bhow to\b/, /\bhow can\b/, /\bappl[yi]/, /\buse case\b/, /\bin practice\b/, /\bimplement\b/, /\bbuild\b/]],
  ['synthesis', [/\bconnect\b/, /\brelat[ei]/, /\bcombine\b/, /\bintegrat[ei]/, /\bsynthesize\b/, /\binsight\b/, /\bimplication\b/]],
];

/** comparison, mechanism, definition, survey, application, synthesis, or general. */
export function classifyTaskType(question: string): string {
  const q = question.toLowerCase();
  let best = 'general';
  let bestScore = 0;
  for (const [taskType, patterns] of TASK_PATTERNS) {
    const score = patterns.filter((p) => p.test(q)).length;
    if (score > bestScore) {
      best = taskType;
      bestScore = score;
    }
  }
  return best;
}

export class DomainProfile {
  node_count = 0;
  edge_count = 0;
  cross_domain_edges = 0;
  density = 0;
  avg_weight = 0;
  success_rate = 0;
  depth = 0;
  recency = 0;
  coverage = 0;
  active_methodologies: string[] = [];

  constructor(public domain: string) {}

  get proficiency(): number {
    const crossDomainBonus = Math.min(0.2, this.cross_domain_edges * 0.02);
    return Math.min(
      1,
      0.25 * this.density +
        0.25 * this.avg_weight +
        0.2 * this.success_rate +
        0.15 * Math.min(1, this.depth / 5) +
        (0.15 * crossDomainBonus) / 0.2,
    );
  }
}

export interface AgentTendencies {
  depth_vs_breadth: number;
  theoretical_vs_practical: number;
  confidence_calibration: number;
  novelty_seeking: number;
}

export interface KnowledgeFrontier {
  isolated_high_value: string[];
  weak_bridges: [string, string, number][];
  curiosity_targets: string[];
}

export interface SkillEntry {
  task_type: string;
  domain: string;
  successes: number;
  total: number;
}

export interface AgentSelfModel {
  profiles: Map<string, DomainProfile>;
  tendencies: AgentTendencies;
  frontier: KnowledgeFrontier;
  skills: SkillEntry[];
  top_domains: string[];
  weakest_domains: string[];
  total_nodes: number;
  total_edges: number;
  avg_edge_weight: number;
  computed_at: number;
}

function defaultTendencies(): AgentTendencies {
  return { depth_vs_breadth: 0, theoretical_vs_practical: 0, confidence_calibration: 0.5, novelty_seeking: 0.5 };
}

export class IntrospectionEngine {
  private cache: AgentSelfModel | null = null;
  private cacheEdgeCount = -1;

  constructor(readonly graph: KnowledgeGraph) {}

  computeSelfModel(): AgentSelfModel {
    if (this.cache && this.cacheEdgeCount === this.graph.edge_count) return this.cache;
    const profiles = this.computeAllProfiles();
    const sorted = [...profiles.values()].sort((a, b) => b.proficiency - a.proficiency);
    const weights = this.graph.edges.map((e) => e.weight);
    const model: AgentSelfModel = {
      profiles,
      tendencies: this.computeTendencies(),
      frontier: this.computeKnowledgeFrontier(),
      skills: this.computeSkillMatrix(),
      top_domains: sorted
        .slice(0, 3)
        .filter((p) => p.proficiency > 0.1)
        .map((p) => p.domain),
      weakest_domains: sorted
        .slice(-3)
        .filter((p) => p.node_count > 0 && p.proficiency < 0.5)
        .map((p) => p.domain),
      total_nodes: this.graph.nodes.size,
      total_edges: this.graph.edge_count,
      avg_edge_weight: weights.reduce((s, w) => s + w, 0) / Math.max(1, weights.length),
      computed_at: Date.now() / 1000,
    };
    this.cache = model;
    this.cacheEdgeCount = this.graph.edge_count;
    return model;
  }

  computeDomainProfile(domain: string): DomainProfile {
    const ids = new Set<string>();
    for (const [id, node] of this.graph.nodes) if (node.metadata.domain === domain) ids.add(id);
    if (!ids.size) return new DomainProfile(domain);

    const domainEdges = this.graph.edges.filter((e) => ids.has(e.source_id) && ids.has(e.target_id));
    const crossEdges = this.graph.edges.filter(
      (e) => ids.has(e.source_id) !== ids.has(e.target_id) && e.successful_co_activations > 0,
    );
    const methodologyIds = new Set<string>();
    for (const e of crossEdges) {
      const other = ids.has(e.source_id) ? e.target_id : e.source_id;
      const node = this.graph.nodes.get(other);
      if (node && (node.node_type === 'methodology' || node.node_type === 'epistemic')) methodologyIds.add(other);
    }
    const relevant = [...domainEdges, ...crossEdges];
    const n = ids.size;
    const maxEdges = n > 1 ? n * (n - 1) : 1;
    const totalCoact = relevant.reduce((s, e) => s + e.co_activations, 0);
    const totalSuccess = relevant.reduce((s, e) => s + e.successful_co_activations, 0);
    const strengthened = relevant.filter((e) => e.last_strengthened > 0).map((e) => e.last_strengthened);

    const profile = new DomainProfile(domain);
    profile.node_count = n;
    profile.edge_count = domainEdges.length;
    profile.cross_domain_edges = crossEdges.length;
    profile.density = domainEdges.length / maxEdges;
    profile.avg_weight = relevant.reduce((s, e) => s + e.weight, 0) / Math.max(1, relevant.length);
    profile.success_rate = totalSuccess / Math.max(1, totalCoact);
    profile.depth = IntrospectionEngine.longestStrongChain(ids, domainEdges);
    profile.recency = strengthened.length ? Math.max(...strengthened) : 0;
    profile.coverage = n / Math.max(1, this.graph.nodes.size);
    profile.active_methodologies = [...methodologyIds]
      .filter((id) => this.graph.nodes.has(id))
      .map((id) => (this.graph.nodes.get(id) as { label: string }).label);
    return profile;
  }

  computeAllProfiles(): Map<string, DomainProfile> {
    const domains = new Set<string>();
    for (const node of this.graph.nodes.values()) {
      const d = node.metadata.domain;
      if (d) domains.add(String(d));
    }
    return new Map([...domains].map((d) => [d, this.computeDomainProfile(d)]));
  }

  computeTendencies(): AgentTendencies {
    const strong = this.graph.edges.filter((e) => e.weight > 0.3 && e.successful_co_activations > 0);
    if (!strong.length) return defaultTendencies();
    return {
      depth_vs_breadth: this.computeDepthVsBreadth(strong),
      theoretical_vs_practical: this.computeTheoreticalPractical(),
      confidence_calibration: IntrospectionEngine.computeConfidenceCalibration(strong),
      novelty_seeking: this.computeNoveltySeeking(),
    };
  }

  private computeDepthVsBreadth(strong: GraphEdge[]): number {
    const outCounts = new Map<string, number>();
    for (const e of strong) outCounts.set(e.source_id, (outCounts.get(e.source_id) ?? 0) + 1);
    if (!outCounts.size) return 0;
    const avgFanout = [...outCounts.values()].reduce((s, v) => s + v, 0) / outCounts.size;
    const all = new Set([...outCounts.keys(), ...this.graph.nodes.keys()]);
    const maxChain = IntrospectionEngine.longestStrongChain(all, strong);
    if (avgFanout <= 0) return 0;
    return Math.max(-1, Math.min(1, (maxChain / avgFanout - 1) / 2));
  }

  private computeTheoreticalPractical(): number {
    const theoretical = new Set(['epistemic', 'concept', 'theory']);
    const practical = new Set(['methodology', 'application', 'tool', 'implementation']);
    let t = 0;
    let p = 0;
    for (const node of this.graph.nodes.values()) {
      if (theoretical.has(node.node_type)) t += 1;
      if (practical.has(node.node_type)) p += 1;
    }
    return t + p === 0 ? 0 : (t - p) / (t + p);
  }

  private static computeConfidenceCalibration(strong: GraphEdge[]): number {
    if (!strong.length) return 0.5;
    const deltas = strong.filter((e) => e.co_activations > 0).map((e) => e.weight - e.successful_co_activations / e.co_activations);
    if (!deltas.length) return 0.5;
    return Math.max(0, Math.min(1, 0.5 + deltas.reduce((s, d) => s + d, 0) / deltas.length));
  }

  private computeNoveltySeeking(): number {
    if (!this.graph.edges.length) return 0.5;
    const threshold = Date.now() / 1000 - 30 * 86400;
    const recent = new Set<string>();
    for (const [id, node] of this.graph.nodes) if (node.created_at > threshold) recent.add(id);
    if (!recent.size) return 0.3;
    const toRecent = this.graph.edges.filter((e) => recent.has(e.target_id) || recent.has(e.source_id)).length;
    return Math.min(1, (toRecent / this.graph.edges.length) * 2);
  }

  computeKnowledgeFrontier(): KnowledgeFrontier {
    const isolated: string[] = [];
    for (const [id, node] of this.graph.nodes) {
      if (node.importance < 0.6) continue;
      const strongOut = (this.graph.outgoing_edges.get(id) ?? []).filter((e) => e.weight > 0.3);
      if (strongOut.length <= 1) isolated.push(id);
    }
    const domains = new Map<string, Set<string>>();
    for (const [id, node] of this.graph.nodes) {
      const d = node.metadata.domain;
      if (!d) continue;
      const key = String(d);
      if (!domains.has(key)) domains.set(key, new Set());
      domains.get(key)?.add(id);
    }
    const weakBridges: [string, string, number][] = [];
    const list = [...domains.keys()];
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const d1 = domains.get(list[i] as string) as Set<string>;
        const d2 = domains.get(list[j] as string) as Set<string>;
        const cross = this.graph.edges.filter(
          (e) => (d1.has(e.source_id) && d2.has(e.target_id)) || (d2.has(e.source_id) && d1.has(e.target_id)),
        );
        if (cross.length) {
          const avg = cross.reduce((s, e) => s + e.weight, 0) / cross.length;
          if (avg < 0.3) weakBridges.push([list[i] as string, list[j] as string, avg]);
        }
      }
    }
    const curiosity: string[] = [];
    for (const id of this.graph.nodes.keys()) {
      const incoming = this.graph.incoming_edges.get(id) ?? [];
      if (!incoming.length) continue;
      const strongIn = incoming.filter((e) => e.weight > 0.5).length;
      const weakIn = incoming.filter((e) => e.weight < 0.2).length;
      if (weakIn > strongIn && weakIn >= 2) curiosity.push(id);
    }
    return {
      isolated_high_value: isolated.slice(0, 10),
      weak_bridges: weakBridges.sort((a, b) => a[2] - b[2]).slice(0, 5),
      curiosity_targets: curiosity.slice(0, 10),
    };
  }

  computeSkillMatrix(): SkillEntry[] {
    const nodeDomain = new Map<string, string>();
    for (const [id, node] of this.graph.nodes) nodeDomain.set(id, String(node.metadata.domain ?? 'unknown'));
    const matrix = new Map<string, [string, string, number, number]>();
    for (const edge of this.graph.edges) {
      const domain = nodeDomain.get(edge.source_id) ?? 'unknown';
      for (const [taskType, counts] of Object.entries(edge.success_by_task_type)) {
        if (Array.isArray(counts) && counts.length >= 2) {
          const key = JSON.stringify([domain, taskType]);
          const entry = matrix.get(key) ?? [domain, taskType, 0, 0];
          entry[2] += Number(counts[0]);
          entry[3] += Number(counts[1]);
          matrix.set(key, entry);
        }
      }
    }
    return [...matrix.values()]
      .sort((a, b) => compareCodePoints(a[0], b[0]) || compareCodePoints(a[1], b[1]))
      .filter((e) => e[3] > 0)
      .map(([domain, taskType, successes, total]) => ({ task_type: taskType, domain, successes, total }));
  }

  static longestStrongChain(nodeIds: Set<string>, edges: GraphEdge[], minWeight = 0.3): number {
    const adj = new Map<string, string[]>();
    for (const e of edges) {
      if (e.weight >= minWeight && nodeIds.has(e.source_id) && nodeIds.has(e.target_id)) {
        if (!adj.has(e.source_id)) adj.set(e.source_id, []);
        adj.get(e.source_id)?.push(e.target_id);
      }
    }
    if (!adj.size) return 0;
    let maxDepth = 0;
    for (const start of adj.keys()) {
      const visited = new Set([start]);
      const queue: [string, number][] = [[start, 1]];
      while (queue.length) {
        const [current, depth] = queue.shift() as [string, number];
        maxDepth = Math.max(maxDepth, depth);
        for (const next of adj.get(current) ?? []) {
          if (!visited.has(next)) {
            visited.add(next);
            queue.push([next, depth + 1]);
          }
        }
      }
    }
    return maxDepth;
  }
}
