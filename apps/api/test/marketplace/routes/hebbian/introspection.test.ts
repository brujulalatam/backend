import { afterEach, describe, expect, it, vi } from 'vitest';
import { IntrospectionEngine } from '@/marketplace/hebbian/introspection';
import { KnowledgeGraph, RelationType } from '@/marketplace/hebbian/knowledge-graph';
import { buildPersonalityPrompt, PersonalitySynthesizer } from '@/marketplace/hebbian/personality';
import { emptySelfModel } from '@test/marketplace/routes/hebbian/helpers';

/**
 * Port of agent/tests/test_hebbian_introspection.py: IntrospectionEngine
 * (hebbian/introspection.ts), PersonalitySynthesizer (hebbian/personality.ts)
 * and edge serialisation (hebbian/knowledge-graph.ts).
 */
afterEach(() => {
  vi.restoreAllMocks();
});

/** Small graph with two domains (alpha, beta) and one strong intra-domain edge. */
function makeGraphWithDomains(): KnowledgeGraph {
  const g = new KnowledgeGraph();
  g.addNode('a1', 'Alpha concept', 'concept', { attributes: {}, content: '', importance: 0.8 }).metadata.domain = 'alpha';
  g.addNode('a2', 'Alpha detail', 'concept', { attributes: {}, content: '', importance: 0.7 }).metadata.domain = 'alpha';
  g.addNode('b1', 'Beta concept', 'concept', { attributes: {}, content: '', importance: 0.9 }).metadata.domain = 'beta';

  const edge = g.addEdge('a1', 'a2', RelationType.RELATED_TO, { weight: 0.6 });
  edge.co_activations = 5;
  edge.successful_co_activations = 4;
  edge.success_by_task_type = { comparison: [3, 5] };

  g.addEdge('a1', 'b1', RelationType.RELATED_TO, { weight: 0.15 });
  return g;
}

describe('IntrospectionEngine', () => {
  it('computes a self-model on an empty graph', () => {
    const model = new IntrospectionEngine(new KnowledgeGraph()).computeSelfModel();
    expect(model.profiles).toBeInstanceOf(Map);
    expect(model.total_nodes).toBe(0);
    expect(model.total_edges).toBe(0);
  });

  it('profiles a domain', () => {
    const profile = new IntrospectionEngine(makeGraphWithDomains()).computeDomainProfile('alpha');
    expect(profile.domain).toBe('alpha');
    expect(profile.node_count).toBe(2);
    expect(profile.edge_count).toBeGreaterThanOrEqual(1); // at least the a1->a2 intra-domain edge
  });

  it('computes tendencies within bounds', () => {
    const tendencies = new IntrospectionEngine(makeGraphWithDomains()).computeTendencies();
    expect(tendencies.depth_vs_breadth).toBeGreaterThanOrEqual(-1);
    expect(tendencies.depth_vs_breadth).toBeLessThanOrEqual(1);
  });

  it('finds an isolated high-value node on the frontier', () => {
    const g = new KnowledgeGraph();
    g.addNode('iso1', 'Isolated', 'concept', { importance: 0.9 });
    expect(new IntrospectionEngine(g).computeKnowledgeFrontier().isolated_high_value).toContain('iso1');
  });

  it('makes zero LLM calls (pure topology analysis)', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const model = new IntrospectionEngine(makeGraphWithDomains()).computeSelfModel();
    expect(model.computed_at).toBeGreaterThan(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('BehavioralEngine', () => {
  // Skipped: research_agent/hebbian/behavioral.py (BehavioralEngine.compute_retrieval_primes)
  // is not ported; the server never used it.
  it.skip('computes no retrieval primes on an empty graph (BehavioralEngine not ported)', () => undefined);
  it.skip('computes numeric primes (BehavioralEngine not ported)', () => undefined);
});

describe('PersonalitySynthesizer', () => {
  it('synthesises a snapshot from an empty model', () => {
    const snapshot = new PersonalitySynthesizer().synthesize(emptySelfModel());
    expect(typeof snapshot.description).toBe('string');
    expect(Array.isArray(snapshot.strengths)).toBe(true);
    expect(typeof snapshot.reasoning_style).toBe('string');
  });

  it('builds a non-empty personality prompt', () => {
    const model = new IntrospectionEngine(makeGraphWithDomains()).computeSelfModel();
    const prompt = buildPersonalityPrompt(new PersonalitySynthesizer().synthesize(model));
    expect(typeof prompt).toBe('string');
    expect(prompt.length).toBeGreaterThan(0);
  });
});

describe('GraphEdge serialisation', () => {
  it('includes success_by_task_type in toDict()', () => {
    const g = new KnowledgeGraph();
    g.addNode('x', 'X', 'concept');
    g.addNode('y', 'Y', 'concept');
    const edge = g.addEdge('x', 'y', RelationType.RELATED_TO, { weight: 0.5 });
    edge.success_by_task_type = { comparison: [3, 5], mechanism: [1, 2] };
    const d = edge.toDict();
    expect(d).toHaveProperty('success_by_task_type');
    expect((d.success_by_task_type as Record<string, number[]>).comparison).toEqual([3, 5]);
  });

  // Skipped: the second half of test_success_by_task_type_persists round-trips the graph
  // through KnowledgeGraph.save()/load() (a JSON file), which is not ported: the port
  // persists through GraphPersistence only (its success_by_task_type round trip is in
  // research-improvements.test.ts).
  it.skip('round-trips success_by_task_type through KnowledgeGraph.save/load (JSON file API not ported)', () => undefined);
});
