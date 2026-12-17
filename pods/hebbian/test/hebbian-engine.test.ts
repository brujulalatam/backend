import { describe, expect, it } from 'vitest';

import { HebbianEdgeEngine } from '@/graph/hebbian-engine';
import { type GraphEdge, KnowledgeGraph, RelationType } from '@/graph/knowledge-graph';
import { KnowledgeLoader } from '@/graph/loader';
import { pyTime } from '@/py';

function graphWithEdge(weight = 0.5): [KnowledgeGraph, HebbianEdgeEngine, GraphEdge] {
  const graph = new KnowledgeGraph();
  graph.addNode('a', 'A', 'fact', { content: 'Node A' });
  graph.addNode('b', 'B', 'fact', { content: 'Node B' });
  const edge = graph.addEdge('a', 'b', RelationType.RELATED_TO, { weight });
  return [graph, new HebbianEdgeEngine(graph), edge];
}

function makeSystem(): [KnowledgeGraph, HebbianEdgeEngine] {
  const graph = new KnowledgeGraph();
  return [graph, new HebbianEdgeEngine(graph)];
}

// Ported from test_hebbian_research_improvements.py::TestSNAPWeightUpdate.
describe('SNAP sigmoidal growth', () => {
  it('changes mid-range weights faster than extremes', () => {
    const deltas = new Map<number, number>();
    for (const w of [0.1, 0.5, 0.9]) {
      const [, engine, edge] = graphWithEdge(w);
      const original = edge.weight;
      edge.lastStrengthened = pyTime() - 100;
      edge.coActivations = 5;
      edge.successfulCoActivations = 4;
      engine.strengthenEdge(edge, 1.0, pyTime(), 'test');
      deltas.set(w, Math.abs(edge.weight - original));
    }
    expect(deltas.get(0.5)!).toBeGreaterThan(deltas.get(0.1)!);
    expect(deltas.get(0.5)!).toBeGreaterThan(deltas.get(0.9)!);
  });

  it('never exceeds the bounds', () => {
    const [, engine, edge] = graphWithEdge(0.99);
    edge.coActivations = 1;
    edge.successfulCoActivations = 1;
    engine.learningRate = 10.0;
    engine.strengthenEdge(edge, 5.0, pyTime(), 'test');
    expect(edge.weight).toBeGreaterThanOrEqual(0);
    expect(edge.weight).toBeLessThanOrEqual(1);
  });

  it('barely changes a saturated weight', () => {
    const [, engine, edge] = graphWithEdge(0.99);
    edge.coActivations = 10;
    edge.successfulCoActivations = 10;
    edge.lastStrengthened = pyTime() - 3600;
    const original = edge.weight;
    engine.strengthenEdge(edge, 1.0, pyTime(), 'test');
    expect(Math.abs(edge.weight - original)).toBeLessThan(0.01);
  });

  it('does not change a zero weight', () => {
    const [, engine, edge] = graphWithEdge(0.01);
    edge.weight = 0.0;
    edge.coActivations = 5;
    edge.successfulCoActivations = 5;
    engine.strengthenEdge(edge, 1.0, pyTime(), 'test');
    expect(edge.weight).toBe(0.0);
  });

  it('records task usage counters like the Python engine', () => {
    const [graph, engine] = graphWithEdge(0.5);
    graph.addEdge('b', 'a', RelationType.RELATED_TO, { weight: 0.5 });
    expect(engine.strengthen(['a', 'b'], true, 'research')).toEqual({ pairs_updated: 1 });
    const edge = graph.getEdges('a', 'b')[0];
    expect(edge.coActivations).toBe(1);
    expect(edge.successfulCoActivations).toBe(1);
    // [success] index bump from _record_task_usage, then both counters from _strengthen_edge.
    expect(edge.successByTaskType.research).toEqual([1, 2]);
    expect(engine.strengthen(['a', 'b'], false, 'research')).toEqual({ pairs_updated: 1 });
    expect(edge.successByTaskType.research).toEqual([2, 2]);
  });
});

// Ported from test_hebbian_research_improvements.py::TestSleepMethod.
describe('sleep renormalization', () => {
  it('reduces edge weights', () => {
    const [, engine, edge] = graphWithEdge(0.8);
    edge.lastStrengthened = pyTime() - 7200;
    edge.successfulCoActivations = 0;
    expect(engine.sleep(0.9, 0.1).edges_touched).toBe(1);
    expect(edge.weight).toBeLessThan(0.8);
  });

  it('lets fresh edges resist decay', () => {
    const [, engine1, fresh] = graphWithEdge(0.8);
    fresh.lastStrengthened = pyTime();
    engine1.sleep(0.5, 0.1);
    const [, engine2, stale] = graphWithEdge(0.8);
    stale.lastStrengthened = pyTime() - 86400;
    engine2.sleep(0.5, 0.1);
    expect(fresh.weight).toBeGreaterThan(stale.weight);
  });

  it('lets successful edges resist decay', () => {
    const [, engine1, successful] = graphWithEdge(0.8);
    successful.lastStrengthened = pyTime() - 3600;
    successful.successfulCoActivations = 20;
    engine1.sleep(0.5, 0.1);
    const [, engine2, unused] = graphWithEdge(0.8);
    unused.lastStrengthened = pyTime() - 3600;
    engine2.sleep(0.5, 0.1);
    expect(successful.weight).toBeGreaterThan(unused.weight);
  });

  it('preserves bounds with noise', () => {
    const [, engine, edge] = graphWithEdge(0.05);
    edge.lastStrengthened = pyTime() - 86400;
    engine.sleep(0.5, 0.1, 0.5);
    expect(edge.weight).toBeGreaterThanOrEqual(0);
    expect(edge.weight).toBeLessThanOrEqual(1);
    const [, engine2, edge2] = graphWithEdge(0.5);
    edge2.lastStrengthened = pyTime() - 3600;
    engine2.sleep(0.9, 0.1, 0.01);
    expect(edge2.weight).toBeGreaterThanOrEqual(0);
    expect(edge2.weight).toBeLessThanOrEqual(1);
  });
});

describe('decay and prune', () => {
  it('decays edges past the grace period and prunes weak ones', () => {
    const [graph, engine, edge] = graphWithEdge(0.04);
    edge.lastStrengthened = pyTime() - 30 * 86400;
    expect(engine.decayAll()).toEqual({ edges_decayed: 1 });
    expect(edge.weight).toBeLessThan(0.04);
    expect(engine.prune()).toBe(1);
    expect(graph.edges).toHaveLength(0);
    expect(graph.outgoingEdges.get('a')).toEqual([]);
    expect(graph.edgeCount).toBe(0);
  });

  it('counts never-active edges as decayed without changing their weight', () => {
    const [, engine, edge] = graphWithEdge(0.5);
    expect(engine.decayAll()).toEqual({ edges_decayed: 1 });
    expect(edge.weight).toBe(0.5);
    expect(edge.lastDecayed).toBeGreaterThan(0);
  });

  // Ported from test_hebbian_validation.py::TestSelectiveForgetting.
  it('keeps important edges at least as long as unimportant ones', () => {
    const [graph, engine] = makeSystem();
    KnowledgeLoader.addNode(graph, 'core_a', 'Core A', 'Important concept A', 'core', { importance: 0.9 });
    KnowledgeLoader.addNode(graph, 'core_b', 'Core B', 'Important concept B', 'core', { importance: 0.9 });
    KnowledgeLoader.addNode(graph, 'noise_a', 'Noise A', 'Unimportant thing A', 'noise', { importance: 0.1 });
    KnowledgeLoader.addNode(graph, 'noise_b', 'Noise B', 'Unimportant thing B', 'noise', { importance: 0.1 });
    engine.strengthen(['core_a', 'core_b'], true);
    engine.strengthen(['noise_a', 'noise_b'], true);
    const thirtyDaysAgo = pyTime() - 30 * 86400;
    for (const edges of graph.outgoingEdges.values()) {
      for (const edge of edges) {
        edge.lastStrengthened = thirtyDaysAgo;
        edge.lastDecayed = thirtyDaysAgo;
      }
    }
    engine.decayAll();
    expect(graph.getEdges('core_a', 'core_b').length).toBeGreaterThan(0);
    expect(graph.getEdges('noise_a', 'noise_b').length).toBeGreaterThan(0);
    engine.prune();
    if (graph.getEdges('noise_a', 'noise_b').length > 0) {
      expect(graph.getEdges('core_a', 'core_b').length).toBeGreaterThan(0);
    }
  });

  it('makes reliable edges stronger than unreliable ones', () => {
    const [graph, engine] = makeSystem();
    for (const id of ['good_a', 'good_b', 'bad_a', 'bad_b']) {
      KnowledgeLoader.addNode(graph, id, id, `fact ${id}`, 'core', { importance: 0.5 });
    }
    for (let i = 0; i < 10; i++) engine.strengthen(['good_a', 'good_b'], true);
    for (let i = 0; i < 10; i++) engine.strengthen(['bad_a', 'bad_b'], i < 2);
    expect(graph.getEdges('good_a', 'good_b')[0].weight).toBeGreaterThan(graph.getEdges('bad_a', 'bad_b')[0].weight);
  });
});

// Ported from test_hebbian_validation.py (one-shot association, interference, non-interference, speed).
describe('associations', () => {
  it('creates a usable edge after a single exposure', () => {
    const [graph, engine] = makeSystem();
    KnowledgeLoader.addNode(graph, 'purple_elephants', 'Purple Elephants', 'A fictional concept', 'fiction');
    KnowledgeLoader.addNode(graph, 'quantum_computing', 'Quantum Computing', 'Using qubits', 'science');
    engine.strengthen(['purple_elephants', 'quantum_computing'], true);
    const edges = graph.getEdges('purple_elephants', 'quantum_computing');
    expect(edges.length).toBeGreaterThan(0);
    expect(edges[0].weight).toBeGreaterThan(0.05);
  });

  it('does not touch unrelated edges', () => {
    const [graph, engine] = makeSystem();
    KnowledgeLoader.addNode(graph, 'a1', 'Rust Language', 'Rust is a systems programming language', 'tech');
    KnowledgeLoader.addNode(graph, 'a2', 'Memory Safety', 'Rust ensures memory safety without GC', 'tech');
    engine.strengthen(['a1', 'a2'], true);
    const initial = graph.getEdges('a1', 'a2')[0].weight;
    for (let i = 0; i < 100; i++) {
      KnowledgeLoader.addNode(graph, `x_${i}_a`, `Node ${i}A`, `Content ${i}A`, 'noise');
      KnowledgeLoader.addNode(graph, `x_${i}_b`, `Node ${i}B`, `Content ${i}B`, 'noise');
      engine.strengthen([`x_${i}_a`, `x_${i}_b`], true);
    }
    expect(graph.getEdges('a1', 'a2')[0].weight).toBe(initial);
  });

  it('leaves node data and embeddings unchanged', () => {
    const [graph, engine] = makeSystem();
    const embedding = Float32Array.from({ length: 768 }, () => Math.random());
    const copy = Float32Array.from(embedding);
    KnowledgeLoader.addNode(graph, 'stable_1', 'Stable Node 1', 'Original content that must not change', 'test', {
      importance: 0.7,
    });
    graph.nodes.get('stable_1')!.embedding = embedding;
    KnowledgeLoader.addNode(graph, 'stable_2', 'Stable Node 2', 'Another stable node', 'test', { importance: 0.5 });
    for (let i = 0; i < 100; i++) engine.strengthen(['stable_1', 'stable_2'], true);
    const node = graph.nodes.get('stable_1')!;
    expect(node.content).toBe('Original content that must not change');
    expect(node.label).toBe('Stable Node 1');
    expect(node.importance).toBe(0.7);
    expect(node.embedding).toEqual(copy);
  });

  it('only raises weights on success and only lowers them on decay', () => {
    const [graph, engine] = makeSystem();
    KnowledgeLoader.addNode(graph, 'iso_a', 'Isolated A', 'Content A', 'test');
    KnowledgeLoader.addNode(graph, 'iso_b', 'Isolated B', 'Content B', 'test');
    engine.strengthen(['iso_a', 'iso_b'], true);
    const edge = graph.getEdges('iso_a', 'iso_b')[0];
    const w1 = edge.weight;
    engine.strengthen(['iso_a', 'iso_b'], true);
    const w2 = edge.weight;
    expect(w2).toBeGreaterThanOrEqual(w1);
    engine.decayAll();
    expect(edge.weight).toBeLessThanOrEqual(w2);
  });

  it('is fast enough for real-time use', () => {
    const [graph, engine] = makeSystem();
    for (let i = 0; i < 200; i++) KnowledgeLoader.addNode(graph, `n_${i}`, `Node ${i}`, `Content ${i}`, 'test');
    let start = performance.now();
    for (let round = 0; round < 10; round++) {
      for (let i = 0; i < 100; i++) engine.strengthen([`n_${i}`, `n_${(i + 1) % 100}`], true);
    }
    expect(performance.now() - start).toBeLessThan(1000);
    start = performance.now();
    engine.decayAll();
    expect(performance.now() - start).toBeLessThan(500);
  });

  it('scales in-degree and offers weak neighbours for exploration', () => {
    const [graph, engine] = makeSystem();
    graph.addNode('hub', 'Hub', 'fact');
    for (let i = 0; i < 8; i++) {
      graph.addNode(`s${i}`, `S${i}`, 'fact');
      graph.addEdge(`s${i}`, 'hub', RelationType.RELATED_TO, { weight: 1.0 });
    }
    engine.enforceInDegreeCeiling();
    const total = (graph.incomingEdges.get('hub') ?? []).reduce((sum, edge) => sum + edge.weight, 0);
    expect(total).toBeCloseTo(5.0);

    graph.addNode('weak', 'Weak', 'fact');
    graph.addEdge('hub', 'weak', RelationType.RELATED_TO, { weight: 0.2 });
    expect(engine.getExplorationCandidates(['hub'], 2)).toEqual(['weak']);
  });
});
