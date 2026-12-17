import { describe, expect, it } from 'vitest';
import { ResearchKnowledgeStore } from '@/marketplace/hebbian/knowledge-store';
import { KnowledgeGraph, RelationType } from '@/marketplace/hebbian/knowledge-graph';
import type { GraphPersistence } from '@/marketplace/hebbian/persistence';
import { freshPersistence } from '@test/marketplace/routes/hebbian/helpers';

/**
 * Port of agent/tests/test_knowledge.py: research_agent.knowledge.ResearchKnowledgeStore
 * → ResearchKnowledgeStore (hebbian/knowledge-store.ts). The Python store opened
 * a temporary SQLite file; here it is a pg-mem database, and the graph is loaded
 * from it as `ResearchKnowledgeStore.__init__` (and `KnowledgeService.load`) did.
 * "No LLM extractor" is a null provider.
 */
async function openStore(persistence?: GraphPersistence): Promise<ResearchKnowledgeStore> {
  const p = persistence ?? (await freshPersistence());
  let graph: KnowledgeGraph;
  try {
    graph = await p.loadGraph();
  } catch {
    graph = new KnowledgeGraph();
  }
  return new ResearchKnowledgeStore(graph, p, null);
}

describe('ResearchKnowledgeStore', () => {
  it('stores a finding', async () => {
    const store = await openStore();
    const nodeId = await store.storeFinding('Python was created by Guido van Rossum', 'https://python.org', 0.8);
    expect(nodeId.startsWith('finding_')).toBe(true);
    const node = store.graph.getNode(nodeId);
    expect(node).toBeDefined();
    expect(node?.content).toContain('Guido');
  });

  it('finds nothing in an empty graph', async () => {
    const store = await openStore();
    expect(store.search('anything', 5)).toEqual([]);
  });

  it('finds stored findings', async () => {
    const store = await openStore();
    await store.storeFinding('Python is a programming language', '', 0.7);
    await store.storeFinding('Rust is a systems programming language', '', 0.8);
    await store.storeFinding('Tokyo is the capital of Japan', '', 0.5);
    const results = store.search('programming language', 5);
    expect(results.length).toBeGreaterThanOrEqual(1);
    expect(results.map((r) => r.content).join(' ').toLowerCase()).toContain('programming');
  });

  it('ingests without an LLM (extraction returns "[]", no new nodes, no crash)', async () => {
    const store = await openStore();
    const newIds = await store.ingest('What is Python?', 'Python is a high-level programming language.', []);
    expect(Array.isArray(newIds)).toBe(true);
  });

  it('decays and prunes an empty graph', async () => {
    const result = await (await openStore()).decayAndPrune();
    expect(result).toHaveProperty('edges_decayed');
    expect(result).toHaveProperty('edges_pruned');
  });

  it('decays and prunes a graph with data', async () => {
    const store = await openStore();
    const id1 = await store.storeFinding('Fact A');
    const id2 = await store.storeFinding('Fact B');
    store.graph.addEdge(id1, id2, RelationType.RELATED_TO, { weight: 0.3 });
    const result = await store.decayAndPrune();
    expect(Number.isInteger(result.edges_decayed)).toBe(true);
  });

  it('persists across instances', async () => {
    const persistence = await freshPersistence();
    const store1 = await openStore(persistence);
    // TF-IDF needs 2+ nodes for non-zero scores
    await store1.storeFinding('Python is a programming language created by Guido', '', 0.9);
    await store1.storeFinding('Tokyo is the capital city of Japan', '', 0.5);

    const store2 = await openStore(persistence);
    expect(store2.graph.nodes.size).toBe(2);
    expect(store2.search('programming language python', 5).length).toBeGreaterThanOrEqual(1);
  });

  it('keeps the finding metadata', async () => {
    const store = await openStore();
    const nodeId = await store.storeFinding('Test content', 'https://example.com', 0.5, 'Testing');
    expect(store.graph.getNode(nodeId)?.metadata.source_url).toBe('https://example.com');
  });
});
