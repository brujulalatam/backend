import { describe, expect, it } from 'vitest';
import { KnowledgeGraph } from '@/marketplace/hebbian/knowledge-graph';
import { makeSystem, nowSeconds, randn } from '@test/marketplace/routes/hebbian/helpers';

/**
 * Port of agent/tests/test_hebbian_validation.py: one-shot association,
 * capacity scaling, selective forgetting, compositionality, high-dimensional
 * embeddings, speed and non-interference of the Hebbian layer. The gate is the
 * Python `make_graph()` one (max_pull_tokens=3000, other options default).
 */
const makeGraph = () => makeSystem(new KnowledgeGraph(), { maxPullTokens: 3000 });

describe('one-shot association', () => {
  it('a single exposure creates a retrievable edge', () => {
    const { g, engine, gate, loader } = makeGraph();
    loader.addNode(g, 'rust_ownership', 'Rust Ownership', 'Rust uses an ownership model for memory safety', 'programming', { nodeType: 'fact' });
    loader.addNode(g, 'borrow_checker', 'Borrow Checker', 'The borrow checker enforces ownership rules at compile time', 'programming', {
      nodeType: 'fact',
    });
    engine.strengthen(['rust_ownership', 'borrow_checker'], true);

    const edges = g.getEdges('rust_ownership', 'borrow_checker');
    expect(edges.length, 'Edge not created after a single exposure').toBeGreaterThan(0);
    expect(edges[0]?.weight, 'Edge too weak after a single exposure').toBeGreaterThan(0.05);
    expect(gate.seedFromContext('Rust ownership model', 5), 'Failed to retrieve the source node').toContain('rust_ownership');
  });

  it('binds a novel arbitrary association', () => {
    const { g, engine, loader } = makeGraph();
    loader.addNode(g, 'purple_elephants', 'Purple Elephants', 'A fictional concept about purple elephants roaming savannas', 'fiction', {
      nodeType: 'fact',
    });
    loader.addNode(g, 'quantum_computing', 'Quantum Computing', 'Using qubits for parallel computation', 'science', { nodeType: 'fact' });
    engine.strengthen(['purple_elephants', 'quantum_computing'], true);
    const edges = g.getEdges('purple_elephants', 'quantum_computing');
    expect(edges.length).toBeGreaterThan(0);
    expect(edges[0]?.weight).toBeGreaterThan(0.05);
  });

  it('retrieves the concept node after one-shot learning', () => {
    const { g, engine, gate, loader } = makeGraph();
    const pairs: [string, string][] = [
      ['capital_france', 'Paris is the capital of France'],
      ['capital_japan', 'Tokyo is the capital of Japan'],
      ['capital_brazil', 'Brasilia is the capital of Brazil'],
      ['capital_germany', 'Berlin is the capital of Germany'],
      ['capital_australia', 'Canberra is the capital of Australia'],
    ];
    for (const [id, content] of pairs) loader.addNode(g, id, content.slice(0, 30), content, 'geography', { nodeType: 'fact', importance: 0.7 });
    loader.addNode(g, 'capitals_concept', 'World Capitals', 'Knowledge about capital cities', 'geography', { nodeType: 'concept', importance: 0.9 });
    for (const [id] of pairs) {
      // Two strengthen calls to meet the min_successful_coactivations threshold
      engine.strengthen([id, 'capitals_concept'], true);
      engine.strengthen([id, 'capitals_concept'], true);
    }
    const results = gate.seedFromContext('capital cities of the world', 10);
    expect(results.length).toBeGreaterThanOrEqual(1);
    expect(results, 'Concept node not found').toContain('capitals_concept');
  });
});

describe('capacity scaling: retrieval degrades gradually, never catastrophically', () => {
  it.each([10, 50, 100, 500])('finds the target among %i nodes', (nNodes) => {
    const { g, gate, loader } = makeGraph();
    loader.addNode(
      g,
      'target_node',
      'Smart Contracts on Blockchain',
      'Smart contracts are self-executing programs on blockchain that automate agreements',
      'technology',
      { nodeType: 'fact', importance: 0.8 },
    );
    const topics = ['cooking', 'sports', 'music', 'history', 'biology', 'physics', 'art', 'literature'];
    for (let i = 0; i < nNodes - 1; i++) {
      const topic = topics[i % topics.length] as string;
      loader.addNode(g, `noise_${i}`, `${topic} fact ${i}`, `This is a ${topic} related fact number ${i} about various things`, topic, {
        nodeType: 'fact',
        importance: 0.3,
      });
    }
    expect(gate.seedFromContext('smart contracts blockchain', 5), `Target not found with ${nNodes} nodes`).toContain('target_node');
  });

  it('has no catastrophic interference', () => {
    const { g, engine, loader } = makeGraph();
    loader.addNode(g, 'a1', 'Rust Language', 'Rust is a systems programming language', 'tech', { nodeType: 'fact' });
    loader.addNode(g, 'a2', 'Memory Safety', 'Rust ensures memory safety without GC', 'tech', { nodeType: 'fact' });
    engine.strengthen(['a1', 'a2'], true);
    const initialWeight = g.getEdges('a1', 'a2')[0]?.weight;

    for (let i = 0; i < 100; i++) {
      loader.addNode(g, `x_${i}_a`, `Node ${i}A`, `Content ${i}A`, 'noise', { nodeType: 'fact' });
      loader.addNode(g, `x_${i}_b`, `Node ${i}B`, `Content ${i}B`, 'noise', { nodeType: 'fact' });
      engine.strengthen([`x_${i}_a`, `x_${i}_b`], true);
    }
    expect(g.getEdges('a1', 'a2')[0]?.weight, 'Original edge weight changed').toBe(initialWeight);
  });
});

describe('selective forgetting', () => {
  it('decay keeps important edges ahead of noise', () => {
    const { g, engine, loader } = makeGraph();
    loader.addNode(g, 'core_a', 'Core A', 'Important concept A', 'core', { nodeType: 'fact', importance: 0.9 });
    loader.addNode(g, 'core_b', 'Core B', 'Important concept B', 'core', { nodeType: 'fact', importance: 0.9 });
    loader.addNode(g, 'noise_a', 'Noise A', 'Unimportant thing A', 'noise', { nodeType: 'fact', importance: 0.1 });
    loader.addNode(g, 'noise_b', 'Noise B', 'Unimportant thing B', 'noise', { nodeType: 'fact', importance: 0.1 });
    engine.strengthen(['core_a', 'core_b'], true);
    engine.strengthen(['noise_a', 'noise_b'], true);

    const thirtyDaysAgo = nowSeconds() - 30 * 86400;
    for (const edges of g.outgoing_edges.values()) {
      for (const edge of edges) {
        edge.last_strengthened = thirtyDaysAgo;
        edge.last_decayed = thirtyDaysAgo;
      }
    }
    engine.decayAll();
    expect(g.getEdges('core_a', 'core_b').length > 0 && g.getEdges('noise_a', 'noise_b').length > 0).toBe(true);
    engine.prune();

    if (g.getEdges('noise_a', 'noise_b').length) {
      expect(g.getEdges('core_a', 'core_b').length, 'Core edges pruned but noise survived: wrong priority').toBeGreaterThan(0);
    }
  });

  it('adapts through the success rate', () => {
    const { g, engine, loader } = makeGraph();
    loader.addNode(g, 'good_a', 'Good A', 'Reliable fact', 'core', { nodeType: 'fact', importance: 0.5 });
    loader.addNode(g, 'good_b', 'Good B', 'Reliable fact B', 'core', { nodeType: 'fact', importance: 0.5 });
    loader.addNode(g, 'bad_a', 'Bad A', 'Unreliable fact', 'core', { nodeType: 'fact', importance: 0.5 });
    loader.addNode(g, 'bad_b', 'Bad B', 'Unreliable fact B', 'core', { nodeType: 'fact', importance: 0.5 });
    for (let i = 0; i < 10; i++) engine.strengthen(['good_a', 'good_b'], true);
    for (let i = 0; i < 10; i++) engine.strengthen(['bad_a', 'bad_b'], i < 2);

    const good = g.getEdges('good_a', 'good_b')[0]?.weight as number;
    const bad = g.getEdges('bad_a', 'bad_b')[0]?.weight as number;
    expect(good, `Good edge (${good}) should be stronger than bad (${bad})`).toBeGreaterThan(bad);
  });
});

describe('compositionality', () => {
  it('transitive retrieval finds the direct match', () => {
    const { g, engine, gate, loader } = makeGraph();
    loader.addNode(g, 'rust', 'Rust Language', 'Rust is a systems programming language', 'tech', { nodeType: 'fact', importance: 0.8 });
    loader.addNode(g, 'ownership', 'Ownership Model', 'Ownership model manages memory without GC', 'tech', { nodeType: 'fact', importance: 0.8 });
    loader.addNode(g, 'data_races', 'Data Race Prevention', 'Ownership prevents data races at compile time', 'tech', {
      nodeType: 'fact',
      importance: 0.8,
    });
    engine.strengthen(['rust', 'ownership'], true);
    engine.strengthen(['rust', 'ownership'], true);
    engine.strengthen(['ownership', 'data_races'], true);
    engine.strengthen(['ownership', 'data_races'], true);
    expect(gate.seedFromContext('Rust programming language', 5), "Direct match 'rust' not found").toContain('rust');
  });

  it('a three-hop chain still finds its first step', () => {
    const { g, engine, gate, loader } = makeGraph();
    const chain: [string, string, string][] = [
      ['step1', 'Step 1', 'First step in the process'],
      ['step2', 'Step 2', 'Second step follows from first'],
      ['step3', 'Step 3', 'Third step follows from second'],
      ['step4', 'Step 4', 'Fourth step concludes the process'],
    ];
    for (const [id, label, content] of chain) loader.addNode(g, id, label, content, 'process', { nodeType: 'fact', importance: 0.7 });
    for (let i = 0; i < chain.length - 1; i++) {
      for (let k = 0; k < 3; k++) engine.strengthen([(chain[i] as string[])[0] as string, (chain[i + 1] as string[])[0] as string], true);
    }
    expect(gate.seedFromContext('First step in the process', 5), 'Step1 not found by TF-IDF').toContain('step1');
  });
});

describe('high-dimensional embeddings (LLM-scale, 768-4096)', () => {
  it.each([768, 1024, 4096])('stores %i-dimensional embeddings', (dims) => {
    const g = new KnowledgeGraph();
    const node1 = g.addNode('hd_1', 'High Dim 1', 'concept', { embedding: randn(dims), content: 'Test content 1' });
    const node2 = g.addNode('hd_2', 'High Dim 2', 'concept', { embedding: randn(dims), content: 'Test content 2' });
    expect(node1.embedding).not.toBeNull();
    expect(node1.embedding?.length).toBe(dims);
    expect(node2.embedding).not.toBeNull();
    expect(node2.embedding?.length).toBe(dims);
  });

  it('cosine similarity separates similar from random vectors at 4096 dims', () => {
    // The original computed the cosine with numpy; here the graph's own
    // findSimilarNodes (cosine over the stored embeddings) computes it.
    const dims = 4096;
    const base = randn(dims);
    const noise = randn(dims);
    const similar = base.map((v, i) => v + (noise[i] as number) * 0.1); // small perturbation
    const g = new KnowledgeGraph();
    g.addNode('base', 'Base', 'concept', { embedding: base });
    g.addNode('similar', 'Similar', 'concept', { embedding: similar });
    g.addNode('different', 'Different', 'concept', { embedding: randn(dims) });
    const scores = new Map(g.findSimilarNodes('base', 5).map(([node, score]) => [node.id, score]));
    expect(scores.get('similar'), 'Similar vectors should have a high cosine').toBeGreaterThan(0.8);
    expect(Math.abs(scores.get('different') as number), 'Random vectors should have a near-zero cosine').toBeLessThan(0.3);
  });
});

describe('speed: updates fast enough for real-time use', () => {
  it('1000 strengthen calls take under 1 s', () => {
    const { g, engine, loader } = makeGraph();
    for (let i = 0; i < 100; i++) loader.addNode(g, `speed_${i}`, `Node ${i}`, `Content ${i}`, 'test', { nodeType: 'fact' });
    const pairs = Array.from({ length: 100 }, (_, i) => [`speed_${i}`, `speed_${(i + 1) % 100}`]);
    const start = performance.now();
    for (let round = 0; round < 10; round++) for (const pair of pairs) engine.strengthen(pair, true);
    const elapsed = (performance.now() - start) / 1000;
    expect(elapsed, `1000 strengthen calls took ${elapsed.toFixed(2)} s`).toBeLessThan(1.0);
  });

  it('retrieval over 500 nodes averages under 100 ms', () => {
    const { g, engine, gate, loader } = makeGraph();
    for (let i = 0; i < 500; i++) {
      loader.addNode(g, `ret_${i}`, `Topic ${i}`, `This is about topic ${i} with various keywords and content`, 'test', { nodeType: 'fact' });
    }
    for (let i = 0; i < 500; i += 2) engine.strengthen([`ret_${i}`, `ret_${i + 1}`], true);
    const start = performance.now();
    for (let k = 0; k < 10; k++) gate.seedFromContext('topic about various keywords', 5);
    const avgMs = (performance.now() - start) / 10;
    expect(avgMs, `Average retrieval took ${avgMs.toFixed(1)} ms`).toBeLessThan(100);
  });

  it('decay over 100 edges takes under 0.5 s', () => {
    const { g, engine, loader } = makeGraph();
    for (let i = 0; i < 200; i++) loader.addNode(g, `dec_${i}`, `Decay ${i}`, `Content ${i}`, 'test', { nodeType: 'fact' });
    for (let i = 0; i < 200; i += 2) engine.strengthen([`dec_${i}`, `dec_${i + 1}`], true);
    const start = performance.now();
    engine.decayAll();
    expect((performance.now() - start) / 1000).toBeLessThan(0.5);
  });
});

describe('non-interference: edge updates never corrupt node data', () => {
  it('leaves node content and embeddings unchanged', () => {
    const { g, engine, loader } = makeGraph();
    const emb = randn(768);
    const embCopy = Float32Array.from(emb);
    loader.addNode(g, 'stable_1', 'Stable Node 1', 'Original content that must not change', 'test', { nodeType: 'fact', importance: 0.7 });
    (g.nodes.get('stable_1') as { embedding: Float32Array | null }).embedding = emb;
    loader.addNode(g, 'stable_2', 'Stable Node 2', 'Another stable node', 'test', { nodeType: 'fact', importance: 0.5 });
    for (let i = 0; i < 100; i++) engine.strengthen(['stable_1', 'stable_2'], true);

    const node = g.nodes.get('stable_1');
    expect(node?.content).toBe('Original content that must not change');
    expect(node?.label).toBe('Stable Node 1');
    expect(node?.importance).toBe(0.7);
    if (node?.embedding) expect(Array.from(node.embedding), 'Embedding was modified by edge updates').toEqual(Array.from(embCopy));
  });

  it('keeps the retrieval order stable under unrelated updates', () => {
    const { g, engine, gate, loader } = makeGraph();
    loader.addNode(g, 'python_lang', 'Python Language', 'Python is a high-level interpreted programming language', 'tech', {
      nodeType: 'fact',
      importance: 0.8,
    });
    loader.addNode(g, 'javascript', 'JavaScript', 'JavaScript is a scripting language for web browsers', 'tech', { nodeType: 'fact', importance: 0.7 });
    const before = gate.seedFromContext('Python programming language', 5);
    for (let i = 0; i < 50; i++) {
      loader.addNode(g, `unrel_${i}`, `Cooking recipe ${i}`, `Recipe for dish number ${i} with ingredients`, 'cooking', { nodeType: 'fact' });
    }
    for (let i = 0; i < 50; i += 2) engine.strengthen([`unrel_${i}`, `unrel_${i + 1}`], true);
    const after = gate.seedFromContext('Python programming language', 5);
    if (before.includes('python_lang')) {
      expect(after, 'Target node dropped from the results after unrelated updates').toContain('python_lang');
    }
  });

  it('edge updates only go up on success and down on decay', () => {
    const { g, engine, loader } = makeGraph();
    loader.addNode(g, 'iso_a', 'Isolated A', 'Content A', 'test', { nodeType: 'fact' });
    loader.addNode(g, 'iso_b', 'Isolated B', 'Content B', 'test', { nodeType: 'fact' });
    engine.strengthen(['iso_a', 'iso_b'], true);
    const edge = g.getEdges('iso_a', 'iso_b')[0];
    const w1 = edge?.weight as number;
    engine.strengthen(['iso_a', 'iso_b'], true);
    const w2 = edge?.weight as number;
    expect(w2, `Weight decreased on success: ${w1} → ${w2}`).toBeGreaterThanOrEqual(w1);
    engine.decayAll();
    // May not change within the grace period; the assertion is one-directional
    expect(edge?.weight as number, 'Weight increased on decay').toBeLessThanOrEqual(w2);
  });
});
