import type { Pool } from 'pg';
import { newDb } from 'pg-mem';
import { describe, expect, it } from 'vitest';
import { HebbianEdgeEngine } from '@/marketplace/hebbian/hebbian-engine';
import { GraphNode, KnowledgeGraph, RelationType } from '@/marketplace/hebbian/knowledge-graph';
import { KnowledgeLoader } from '@/marketplace/hebbian/loader';
import { GraphPersistence } from '@/marketplace/hebbian/persistence';
import { RetrievalGate } from '@/marketplace/hebbian/retrieval-gate';
import { estimateTokens, WorkingMemoryBuffer } from '@/marketplace/hebbian/working-memory';
import { freshPersistence, nowSeconds, strengthenEdge } from '@test/marketplace/routes/hebbian/helpers';

/**
 * Port of agent/tests/test_hebbian_research_improvements.py: SNAP weight
 * updates, homeostatic sleep, log-compressed boost, persistence of
 * success_by_task_type (pg-mem instead of a temporary SQLite file), and the
 * static helpers of the loader and working memory.
 */
function makeGraphWithEdge(weight = 0.5, engineOptions: ConstructorParameters<typeof HebbianEdgeEngine>[1] = {}) {
  const graph = new KnowledgeGraph();
  graph.addNode('a', 'A', 'fact', { content: 'Node A' });
  graph.addNode('b', 'B', 'fact', { content: 'Node B' });
  const edge = graph.addEdge('a', 'b', RelationType.RELATED_TO, { weight });
  return { graph, engine: new HebbianEdgeEngine(graph, engineOptions), edge };
}

describe('SNAP weight update: dW = |W| (1 - |W|) delta', () => {
  it('changes mid-range weights faster than the extremes', () => {
    const results = new Map<number, number>();
    for (const w of [0.1, 0.5, 0.9]) {
      const { engine, edge } = makeGraphWithEdge(w);
      const original = edge.weight;
      edge.last_strengthened = nowSeconds() - 100;
      edge.co_activations = 5;
      edge.successful_co_activations = 4;
      strengthenEdge(engine, edge, 1.0, nowSeconds(), 'test');
      results.set(w, Math.abs(edge.weight - original));
    }
    expect(results.get(0.5), 'Mid-range weight should change more than low weight').toBeGreaterThan(results.get(0.1) as number);
    expect(results.get(0.5), 'Mid-range weight should change more than high weight').toBeGreaterThan(results.get(0.9) as number);
  });

  it('never leaves [0, 1]', () => {
    // learning_rate = 10.0: absurdly high to stress the clamp
    const { engine, edge } = makeGraphWithEdge(0.99, { learningRate: 10.0 });
    edge.co_activations = 1;
    edge.successful_co_activations = 1;
    strengthenEdge(engine, edge, 5.0, nowSeconds(), 'test');
    expect(edge.weight).toBeGreaterThanOrEqual(0);
    expect(edge.weight).toBeLessThanOrEqual(1);
  });

  it('barely changes a saturated weight', () => {
    const { engine, edge } = makeGraphWithEdge(0.99);
    edge.co_activations = 10;
    edge.successful_co_activations = 10;
    edge.last_strengthened = nowSeconds() - 3600;
    const original = edge.weight;
    strengthenEdge(engine, edge, 1.0, nowSeconds(), 'test');
    // SNAP factor at w=0.99: 0.99 * 0.01 = 0.0099, so the delta is tiny
    expect(Math.abs(edge.weight - original)).toBeLessThan(0.01);
  });

  it('does not move a zero weight', () => {
    const { engine, edge } = makeGraphWithEdge(0.01);
    edge.weight = 0.0; // bypass the constructor clamp
    edge.co_activations = 5;
    edge.successful_co_activations = 5;
    strengthenEdge(engine, edge, 1.0, nowSeconds(), 'test');
    expect(edge.weight).toBe(0.0);
  });
});

describe('sleep (homeostatic renormalisation)', () => {
  it('reduces edge weights', () => {
    const { engine, edge } = makeGraphWithEdge(0.8);
    edge.last_strengthened = nowSeconds() - 7200;
    edge.successful_co_activations = 0;
    const result = engine.sleep(0.9, 0.1);
    expect(result.edges_touched).toBe(1);
    expect(edge.weight).toBeLessThan(0.8);
  });

  it('lets fresh edges resist decay', () => {
    const fresh = makeGraphWithEdge(0.8);
    fresh.edge.last_strengthened = nowSeconds();
    fresh.edge.successful_co_activations = 0;
    fresh.engine.sleep(0.5, 0.1);

    const stale = makeGraphWithEdge(0.8);
    stale.edge.last_strengthened = nowSeconds() - 86400;
    stale.edge.successful_co_activations = 0;
    stale.engine.sleep(0.5, 0.1);

    expect(fresh.edge.weight).toBeGreaterThan(stale.edge.weight);
  });

  it('lets successful edges resist decay', () => {
    const successful = makeGraphWithEdge(0.8);
    successful.edge.last_strengthened = nowSeconds() - 3600;
    successful.edge.successful_co_activations = 20;
    successful.engine.sleep(0.5, 0.1);

    const unused = makeGraphWithEdge(0.8);
    unused.edge.last_strengthened = nowSeconds() - 3600;
    unused.edge.successful_co_activations = 0;
    unused.engine.sleep(0.5, 0.1);

    expect(successful.edge.weight).toBeGreaterThan(unused.edge.weight);
  });

  it('preserves the bounds with heavy noise', () => {
    const { engine, edge } = makeGraphWithEdge(0.05);
    edge.last_strengthened = nowSeconds() - 86400;
    engine.sleep(0.5, 0.1, 0.5);
    expect(edge.weight).toBeGreaterThanOrEqual(0);
    expect(edge.weight).toBeLessThanOrEqual(1);
  });

  it('stays in bounds with light noise', () => {
    const { engine, edge } = makeGraphWithEdge(0.5);
    edge.last_strengthened = nowSeconds() - 3600;
    engine.sleep(0.9, 0.1, 0.01);
    expect(edge.weight).toBeGreaterThanOrEqual(0);
    expect(edge.weight).toBeLessThanOrEqual(1);
  });
});

describe('log-compressed boost', () => {
  it('does not give 10 co-activations 10x the boost of 1 (log1p compression)', () => {
    const graph = new KnowledgeGraph();
    graph.addNode('seed', 'Seed', 'fact', { content: 'Seed node text about algorithms' });
    graph.addNode('target1', 'Target1', 'fact', { content: 'Target one' });
    graph.addNode('target10', 'Target10', 'fact', { content: 'Target ten' });
    const e1 = graph.addEdge('seed', 'target1', RelationType.RELATED_TO, { weight: 0.8 });
    e1.successful_co_activations = 1;
    const e10 = graph.addEdge('seed', 'target10', RelationType.RELATED_TO, { weight: 0.8 });
    e10.successful_co_activations = 10;
    const buffer = new WorkingMemoryBuffer(graph);
    const engine = new HebbianEdgeEngine(graph);
    void new RetrievalGate(graph, buffer, engine);

    // Mirrors seed_from_context's boost formula, as the original did
    const seedTfidf = 0.5;
    const boost1 = seedTfidf * e1.weight * Math.log1p(e1.successful_co_activations);
    const boost10 = seedTfidf * e10.weight * Math.log1p(e10.successful_co_activations);
    const ratio = boost10 / boost1;
    // log1p(10) / log1p(1) ≈ 2.398 / 0.693 ≈ 3.46
    expect(ratio).toBeLessThan(5.0);
    expect(ratio).toBeGreaterThan(1.0);
  });
});

describe('persistence', () => {
  it('round-trips success_by_task_type', async () => {
    const persistence = await freshPersistence();
    const graph = new KnowledgeGraph();
    graph.addNode('a', 'A', 'fact', { content: 'Node A' });
    graph.addNode('b', 'B', 'fact', { content: 'Node B' });
    const edge = graph.addEdge('a', 'b', RelationType.RELATED_TO, { weight: 0.7 });
    edge.success_by_task_type = { research: [5, 8], analysis: [3, 3] };

    await persistence.saveGraph(graph);
    const loaded = await persistence.loadGraph();
    const loadedEdges = loaded.getEdges('a', 'b');
    expect(loadedEdges).toHaveLength(1);
    expect(loadedEdges[0]?.success_by_task_type).toEqual({ research: [5, 8], analysis: [3, 3] });
  });

  it('writes success_by_task_type in updateEdgeWeights', async () => {
    const persistence = await freshPersistence();
    const graph = new KnowledgeGraph();
    graph.addNode('x', 'X', 'fact', { content: 'Node X' });
    graph.addNode('y', 'Y', 'fact', { content: 'Node Y' });
    const edge = graph.addEdge('x', 'y', RelationType.RELATED_TO, { weight: 0.5 });
    await persistence.saveGraph(graph);

    edge.weight = 0.9;
    edge.success_by_task_type = { coding: [10, 12] };
    await persistence.updateEdgeWeights([edge]);

    const loadedEdge = (await persistence.loadGraph()).getEdges('x', 'y')[0];
    expect(loadedEdge?.weight).toBeCloseTo(0.9, 10);
    expect(loadedEdge?.success_by_task_type).toEqual({ coding: [10, 12] });
  });

  it('migrates an old schema in place when opened', async () => {
    // The original only round-tripped a fresh database; here the tables first
    // exist without the later columns (valid_until, success_by_task_type).
    // pg-mem's AST-coverage check rejects `CREATE TABLE IF NOT EXISTS` on an
    // existing table (real Postgres does not), so this database turns it off.
    const db = newDb({ noAstCoverageCheck: true });
    const pool = new (db.adapters.createPg() as { Pool: new () => Pool }).Pool();
    await pool.query(
      `CREATE TABLE hebbian_nodes (id TEXT PRIMARY KEY, label TEXT NOT NULL, node_type TEXT NOT NULL,
         attributes TEXT DEFAULT '{}', embedding BYTEA, created_at DOUBLE PRECISION DEFAULT 0.0,
         updated_at DOUBLE PRECISION DEFAULT 0.0, metadata TEXT DEFAULT '{}', content TEXT DEFAULT '',
         summary TEXT DEFAULT '', importance DOUBLE PRECISION DEFAULT 0.5, access_count INTEGER DEFAULT 0,
         last_accessed DOUBLE PRECISION DEFAULT 0.0, pinned INTEGER DEFAULT 0)`,
    );
    await pool.query(
      `CREATE TABLE hebbian_edges (source_id TEXT NOT NULL, target_id TEXT NOT NULL, relation_type TEXT NOT NULL,
         weight DOUBLE PRECISION DEFAULT 1.0, confidence DOUBLE PRECISION DEFAULT 1.0, bidirectional INTEGER DEFAULT 0,
         context TEXT DEFAULT '{}', metadata TEXT DEFAULT '{}', co_activations INTEGER DEFAULT 0,
         successful_co_activations INTEGER DEFAULT 0, last_strengthened DOUBLE PRECISION DEFAULT 0.0,
         last_decayed DOUBLE PRECISION DEFAULT 0.0, UNIQUE(source_id, target_id, relation_type))`,
    );
    const persistence = new GraphPersistence(pool);
    await persistence.ensureTables();

    const graph = new KnowledgeGraph();
    graph.addNode('m', 'M', 'fact', { content: 'Migrate test' });
    graph.addNode('n', 'N', 'fact', { content: 'Migrate test 2' });
    const edge = graph.addEdge('m', 'n', RelationType.RELATED_TO, { weight: 0.3 });
    edge.success_by_task_type = { test: [1, 1] };
    await persistence.saveGraph(graph);
    const loaded = await persistence.loadGraph();
    expect(loaded.getEdges('m', 'n')[0]?.success_by_task_type).toEqual({ test: [1, 1] });
  });
});

describe('loader static methods (callable without an instance)', () => {
  it('addNode', () => {
    const graph = new KnowledgeGraph();
    const node = KnowledgeLoader.addNode(graph, 'test_node', 'Test', 'Test content', 'test_domain');
    expect(node.id).toBe('test_node');
    expect(node.metadata.domain).toBe('test_domain');
  });

  it('removeNode', () => {
    const graph = new KnowledgeGraph();
    graph.addNode('del_me', 'Delete Me', 'fact', { content: 'bye' });
    expect(KnowledgeLoader.removeNode(graph, 'del_me')).toBe(true);
    expect(graph.nodes.has('del_me')).toBe(false);
  });

  it('parseEdges (_parse_edges)', () => {
    const edges = KnowledgeLoader.parseEdges('REQUIRES:node_a, ENABLES:node_b');
    expect(edges).toHaveLength(2);
    expect(edges[0]).toEqual([RelationType.REQUIRES, 'node_a']);
    expect(edges[1]).toEqual([RelationType.ENABLES, 'node_b']);
  });
});

describe('working memory static method', () => {
  it('estimateTokens (_estimate_tokens) is callable without an instance', () => {
    const node = new GraphNode('t', 'T', 'fact');
    node.content = 'hello world test';
    expect(estimateTokens(node)).toBe(Math.max(1, Math.floor('hello world test'.length / 4)));
  });
});
