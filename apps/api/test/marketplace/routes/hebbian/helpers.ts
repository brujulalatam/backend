import { HebbianEdgeEngine } from '@/marketplace/hebbian/hebbian-engine';
import type { AgentSelfModel } from '@/marketplace/hebbian/introspection';
import { type GraphEdge, KnowledgeGraph } from '@/marketplace/hebbian/knowledge-graph';
import { KnowledgeLoader } from '@/marketplace/hebbian/loader';
import { GraphPersistence } from '@/marketplace/hebbian/persistence';
import { RetrievalGate, type RetrievalGateOptions } from '@/marketplace/hebbian/retrieval-gate';
import { WorkingMemoryBuffer } from '@/marketplace/hebbian/working-memory';
import { memPool } from '@test/marketplace/support/db';

/**
 * Shared setup of the Hebbian test ports: the `make_system()` / `make_graph()`
 * factories of the Python tests, a fresh pg-mem persistence (the Python
 * tests used a temporary SQLite file), and small numeric helpers.
 */

/** The gate the ablation and session-continuity tests built. */
export const STRICT_GATE: RetrievalGateOptions = { maxPullTokens: 3000, minSuccessfulCoactivations: 2, minHebbianBoost: 0.05 };

export function makeSystem(graph: KnowledgeGraph = new KnowledgeGraph(), gateOptions: RetrievalGateOptions = STRICT_GATE) {
  const engine = new HebbianEdgeEngine(graph);
  const buffer = new WorkingMemoryBuffer(graph, 5000);
  const gate = new RetrievalGate(graph, buffer, engine, gateOptions);
  return { g: graph, engine, buffer, gate, loader: new KnowledgeLoader() };
}

/** `{nid: f"{node.label} {node.summary} {node.content}"}`. */
export function corpusOf(graph: KnowledgeGraph): Map<string, string> {
  const corpus = new Map<string, string>();
  for (const [id, node] of graph.nodes) corpus.set(id, `${node.label} ${node.summary} ${node.content}`);
  return corpus;
}

/** A `GraphPersistence` on a fresh in-memory database, tables created (the Python constructor did that). */
export async function freshPersistence(): Promise<GraphPersistence> {
  const persistence = new GraphPersistence(memPool());
  await persistence.ensureTables();
  return persistence;
}

/** Copy every node (no edges) into a new graph: the "control" of the session tests. */
export function nodesOnly(graph: KnowledgeGraph): KnowledgeGraph {
  const control = new KnowledgeGraph();
  for (const [id, node] of graph.nodes) {
    control.addNode(id, node.label, node.node_type, { content: node.content, summary: node.summary, importance: node.importance });
  }
  return control;
}

/** `engine._strengthen_edge(...)`: private in the port, called directly as the Python tests did. */
export function strengthenEdge(engine: HebbianEdgeEngine, edge: GraphEdge, importanceFactor: number, now: number, taskType: string): void {
  (engine as unknown as { strengthenEdge(e: GraphEdge, i: number, n: number, t: string): void }).strengthenEdge(
    edge,
    importanceFactor,
    now,
    taskType,
  );
}

/** `time.time()`. */
export function nowSeconds(): number {
  return Date.now() / 1000;
}

/** `np.random.randn(dims).astype(np.float32)`. */
export function randn(dims: number): Float32Array {
  const out = new Float32Array(dims);
  for (let i = 0; i < dims; i++) {
    const u = 1 - Math.random();
    const v = Math.random();
    out[i] = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }
  return out;
}

/** `AgentSelfModel()` with the Python dataclass defaults. */
export function emptySelfModel(): AgentSelfModel {
  return {
    profiles: new Map(),
    tendencies: { depth_vs_breadth: 0, theoretical_vs_practical: 0, confidence_calibration: 0.5, novelty_seeking: 0.5 },
    frontier: { isolated_high_value: [], weak_bridges: [], curiosity_targets: [] },
    skills: [],
    top_domains: [],
    weakest_domains: [],
    total_nodes: 0,
    total_edges: 0,
    avg_edge_weight: 0,
    computed_at: 0,
  };
}

/** Number of edges in `outgoing_edges` (the Python `_count_edges`). */
export function countEdges(graph: KnowledgeGraph): number {
  let count = 0;
  for (const edges of graph.outgoing_edges.values()) count += edges.length;
  return count;
}

/** Largest edge weight (the Python `_max_edge_weight`). */
export function maxEdgeWeight(graph: KnowledgeGraph): number {
  let max = 0;
  for (const edges of graph.outgoing_edges.values()) for (const edge of edges) if (edge.weight > max) max = edge.weight;
  return max;
}
