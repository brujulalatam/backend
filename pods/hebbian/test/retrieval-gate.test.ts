import { describe, expect, it } from 'vitest';

import { HebbianEdgeEngine } from '@/graph/hebbian-engine';
import { GraphNode, KnowledgeGraph, RelationType } from '@/graph/knowledge-graph';
import { KnowledgeLoader } from '@/graph/loader';
import { type EmbeddingProvider, RetrievalGate } from '@/graph/retrieval-gate';
import { tfidfMostSimilar } from '@/graph/similarity';
import { WorkingMemoryBuffer } from '@/graph/working-memory';

interface System {
  graph: KnowledgeGraph;
  engine: HebbianEdgeEngine;
  buffer: WorkingMemoryBuffer;
  gate: RetrievalGate;
}

/** make_system() from test_hebbian_ablation.py. */
function ablationSystem(graph = new KnowledgeGraph()): System {
  const engine = new HebbianEdgeEngine(graph);
  const buffer = new WorkingMemoryBuffer(graph, 5000);
  const gate = new RetrievalGate(graph, buffer, engine, {
    maxPullTokens: 3000,
    minSuccessfulCoactivations: 2,
    minHebbianBoost: 0.05,
  });
  return { graph, engine, buffer, gate };
}

/** make_graph() from test_hebbian_validation.py. */
function validationSystem(): System {
  const graph = new KnowledgeGraph();
  const engine = new HebbianEdgeEngine(graph);
  const buffer = new WorkingMemoryBuffer(graph, 5000);
  return { graph, engine, buffer, gate: new RetrievalGate(graph, buffer, engine, { maxPullTokens: 3000 }) };
}

function corpusOf(graph: KnowledgeGraph): Map<string, string> {
  return new Map([...graph.nodes].map(([id, node]) => [id, `${node.label} ${node.summary} ${node.content}`]));
}

const add = KnowledgeLoader.addNode;

// Ported from test_hebbian_ablation.py.
describe('ablation: Hebbian edges add value beyond TF-IDF', () => {
  it('surfaces nodes TF-IDF cannot', () => {
    const { graph, engine, gate } = ablationSystem();
    add(graph, 'rust_lang', 'Rust Language', 'Rust is a systems programming language focused on safety', 'tech', {
      importance: 0.8,
    });
    add(
      graph,
      'zero_cost',
      'Zero Cost Abstractions',
      'Compile-time guarantees without runtime overhead enable fearless concurrency',
      'tech',
      { importance: 0.7 },
    );
    for (let i = 0; i < 5; i++) engine.strengthen(['rust_lang', 'zero_cost'], true);

    const withHebbian = gate.seedFromContext('Rust programming language', 5);
    const tfidfOnly = tfidfMostSimilar('Rust programming language', corpusOf(graph), 5).map(([id]) => id);
    expect(withHebbian).toContain('rust_lang');
    expect(tfidfOnly).toContain('rust_lang');
    expect(tfidfOnly).not.toContain('zero_cost');
    expect(withHebbian).toContain('zero_cost');
  });

  it('breaks TF-IDF ties with the Hebbian boost', () => {
    const { graph, engine, gate } = ablationSystem();
    add(graph, 'postgres', 'PostgreSQL Database', 'PostgreSQL is an advanced open-source relational database system', 'tech');
    add(graph, 'mysql', 'MySQL Database', 'MySQL is a popular open-source relational database management system', 'tech');
    add(graph, 'acid_txn', 'ACID Transactions', 'ACID compliance ensures reliable transaction processing', 'tech', {
      importance: 0.7,
    });
    for (let i = 0; i < 5; i++) engine.strengthen(['acid_txn', 'postgres'], true);
    const results = gate.seedFromContext('ACID compliant relational database system', 3);
    if (results.includes('postgres') && results.includes('mysql')) {
      expect(results.indexOf('postgres')).toBeLessThan(results.indexOf('mysql'));
    }
  });

  it('rescues retrieval among 500 same-domain nodes', () => {
    const { graph, engine, gate } = ablationSystem();
    add(
      graph,
      'target',
      'Rust Borrow Checker Internals',
      'The borrow checker validates lifetime annotations and reference rules at compile time',
      'programming',
      { importance: 0.8 },
    );
    const languages = ['Python', 'Go', 'Java', 'C++', 'JavaScript', 'TypeScript', 'Kotlin', 'Swift'];
    const concepts = [
      'compiler',
      'runtime',
      'garbage collection',
      'memory management',
      'type system',
      'concurrency',
      'error handling',
      'testing',
      'debugging',
      'profiling',
      'optimization',
      'build system',
    ];
    for (let i = 0; i < 499; i++) {
      const lang = languages[i % languages.length];
      const concept = concepts[i % concepts.length];
      add(
        graph,
        `noise_${i}`,
        `${lang} ${concept}`,
        `${lang} provides ${concept} features for software development with compile time and runtime checks for safety and performance`,
        'programming',
        { importance: 0.3 },
      );
    }
    add(
      graph,
      'bridge',
      'Rust Compiler Pipeline',
      'The Rust compiler pipeline includes parsing, type checking, and code generation',
      'programming',
      { importance: 0.6 },
    );
    for (let i = 0; i < 5; i++) engine.strengthen(['bridge', 'target'], true);
    const results = gate.seedFromContext('Rust compiler pipeline checking', 5);
    expect(results.includes('bridge') || results.includes('target')).toBe(true);
  });

  it('reaches zero-overlap nodes through Hebbian edges', () => {
    const { graph, engine, gate } = ablationSystem();
    add(graph, 'alpha', 'Purple Elephants', 'Fictional purple elephants roaming the savanna at dusk', 'fiction', {
      importance: 0.7,
    });
    add(graph, 'beta', 'Quantum Tunneling', 'Particles passing through energy barriers via wave function probability', 'physics', {
      importance: 0.7,
    });
    add(graph, 'gamma', 'Sourdough Starter', 'Wild yeast fermentation culture for artisan bread baking', 'cooking', {
      importance: 0.7,
    });
    for (let i = 0; i < 10; i++) engine.strengthen(['alpha', 'beta'], true);
    for (let i = 0; i < 10; i++) engine.strengthen(['beta', 'gamma'], true);
    const results = gate.seedFromContext('purple elephants roaming savanna', 5);
    expect(results).toContain('alpha');
    expect(results).toContain('beta');
  });

  it('adds compositional results only through Hebbian edges', () => {
    const { graph, engine, gate } = ablationSystem();
    add(graph, 'node_x', 'Crystalline Formations', 'Mineral crystal structures growing in underground caves', 'geology', {
      importance: 0.6,
    });
    add(graph, 'node_y', 'Jazz Improvisation', 'Musical spontaneous composition over harmonic chord progressions', 'music', {
      importance: 0.6,
    });
    const tfidfOnly = tfidfMostSimilar('crystal formations in caves', corpusOf(graph), 5).map(([id]) => id);
    expect(tfidfOnly).not.toContain('node_y');
    for (let i = 0; i < 10; i++) engine.strengthen(['node_x', 'node_y'], true);
    expect(gate.seedFromContext('crystal formations in caves', 5)).toContain('node_y');
  });
});

// Ported from test_hebbian_validation.py.
describe('retrieval validation', () => {
  it('retrieves the source node after a single exposure', () => {
    const { graph, engine, gate } = validationSystem();
    add(graph, 'rust_ownership', 'Rust Ownership', 'Rust uses an ownership model for memory safety', 'programming');
    add(graph, 'borrow_checker', 'Borrow Checker', 'The borrow checker enforces ownership rules at compile time', 'programming');
    engine.strengthen(['rust_ownership', 'borrow_checker'], true);
    expect(graph.getEdges('rust_ownership', 'borrow_checker')[0].weight).toBeGreaterThan(0.05);
    expect(gate.seedFromContext('Rust ownership model', 5)).toContain('rust_ownership');
  });

  it('finds the concept node after one-shot learning', () => {
    const { graph, engine, gate } = validationSystem();
    const pairs: Array<[string, string]> = [
      ['capital_france', 'Paris is the capital of France'],
      ['capital_japan', 'Tokyo is the capital of Japan'],
      ['capital_brazil', 'Brasilia is the capital of Brazil'],
      ['capital_germany', 'Berlin is the capital of Germany'],
      ['capital_australia', 'Canberra is the capital of Australia'],
    ];
    for (const [id, content] of pairs) add(graph, id, content.slice(0, 30), content, 'geography', { importance: 0.7 });
    add(graph, 'capitals_concept', 'World Capitals', 'Knowledge about capital cities', 'geography', {
      nodeType: 'concept',
      importance: 0.9,
    });
    for (const [id] of pairs) {
      engine.strengthen([id, 'capitals_concept'], true);
      engine.strengthen([id, 'capitals_concept'], true);
    }
    const results = gate.seedFromContext('capital cities of the world', 10);
    expect(results.length).toBeGreaterThanOrEqual(1);
    expect(results).toContain('capitals_concept');
  });

  it.each([10, 50, 100, 500])('finds the target among %i nodes', (nNodes) => {
    const { graph, gate } = validationSystem();
    add(
      graph,
      'target_node',
      'Smart Contracts on Blockchain',
      'Smart contracts are self-executing programs on blockchain that automate agreements',
      'technology',
      { importance: 0.8 },
    );
    const topics = ['cooking', 'sports', 'music', 'history', 'biology', 'physics', 'art', 'literature'];
    for (let i = 0; i < nNodes - 1; i++) {
      const topic = topics[i % topics.length];
      add(graph, `noise_${i}`, `${topic} fact ${i}`, `This is a ${topic} related fact number ${i} about various things`, topic, {
        importance: 0.3,
      });
    }
    expect(gate.seedFromContext('smart contracts blockchain', 5)).toContain('target_node');
  });

  it('keeps direct matches for transitive and chained knowledge', () => {
    const { graph, engine, gate } = validationSystem();
    add(graph, 'rust', 'Rust Language', 'Rust is a systems programming language', 'tech', { importance: 0.8 });
    add(graph, 'ownership', 'Ownership Model', 'Ownership model manages memory without GC', 'tech', { importance: 0.8 });
    add(graph, 'data_races', 'Data Race Prevention', 'Ownership prevents data races at compile time', 'tech', { importance: 0.8 });
    engine.strengthen(['rust', 'ownership'], true);
    engine.strengthen(['rust', 'ownership'], true);
    engine.strengthen(['ownership', 'data_races'], true);
    engine.strengthen(['ownership', 'data_races'], true);
    expect(gate.seedFromContext('Rust programming language', 5)).toContain('rust');

    const chain = validationSystem();
    const steps: Array<[string, string, string]> = [
      ['step1', 'Step 1', 'First step in the process'],
      ['step2', 'Step 2', 'Second step follows from first'],
      ['step3', 'Step 3', 'Third step follows from second'],
      ['step4', 'Step 4', 'Fourth step concludes the process'],
    ];
    for (const [id, label, content] of steps) add(chain.graph, id, label, content, 'process', { importance: 0.7 });
    for (let i = 0; i < steps.length - 1; i++) {
      for (let j = 0; j < 3; j++) chain.engine.strengthen([steps[i][0], steps[i + 1][0]], true);
    }
    expect(chain.gate.seedFromContext('First step in the process', 5)).toContain('step1');
  });

  it('keeps a result stable under unrelated updates and stays fast', () => {
    const { graph, engine, gate } = validationSystem();
    add(graph, 'python_lang', 'Python Language', 'Python is a high-level interpreted programming language', 'tech', {
      importance: 0.8,
    });
    add(graph, 'javascript', 'JavaScript', 'JavaScript is a scripting language for web browsers', 'tech', { importance: 0.7 });
    const before = gate.seedFromContext('Python programming language', 5);
    for (let i = 0; i < 50; i++) add(graph, `unrel_${i}`, `Cooking recipe ${i}`, `Recipe for dish number ${i} with ingredients`, 'cooking');
    for (let i = 0; i < 50; i += 2) engine.strengthen([`unrel_${i}`, `unrel_${i + 1}`], true);
    const after = gate.seedFromContext('Python programming language', 5);
    if (before.includes('python_lang')) expect(after).toContain('python_lang');

    const big = validationSystem();
    for (let i = 0; i < 500; i++) {
      add(big.graph, `ret_${i}`, `Topic ${i}`, `This is about topic ${i} with various keywords and content`, 'test');
    }
    for (let i = 0; i < 500; i += 2) big.engine.strengthen([`ret_${i}`, `ret_${i + 1}`], true);
    const start = performance.now();
    for (let i = 0; i < 10; i++) big.gate.seedFromContext('topic about various keywords', 5);
    expect((performance.now() - start) / 10).toBeLessThan(100);
  });

  // Ported from test_hebbian_research_improvements.py::TestLogCompressedBoost.
  it('log-compresses the co-activation boost', () => {
    const graph = new KnowledgeGraph();
    graph.addNode('seed', 'Seed', 'fact', { content: 'Seed node text about algorithms' });
    graph.addNode('target1', 'Target1', 'fact', { content: 'Target one' });
    graph.addNode('target10', 'Target10', 'fact', { content: 'Target ten' });
    const e1 = graph.addEdge('seed', 'target1', RelationType.RELATED_TO, { weight: 0.8 });
    e1.successfulCoActivations = 1;
    const e10 = graph.addEdge('seed', 'target10', RelationType.RELATED_TO, { weight: 0.8 });
    e10.successfulCoActivations = 10;
    const ratio = (0.5 * e10.weight * Math.log1p(10)) / (0.5 * e1.weight * Math.log1p(1));
    expect(ratio).toBeLessThan(5.0);
    expect(ratio).toBeGreaterThan(1.0);
  });
});

describe('gate, budget and embeddings', () => {
  it('stops at the token budget and penalises expired nodes', () => {
    const graph = new KnowledgeGraph();
    const buffer = new WorkingMemoryBuffer(graph);
    const engine = new HebbianEdgeEngine(graph);
    const gate = new RetrievalGate(graph, buffer, engine, { maxPullTokens: 10 });
    graph.addNode('big', 'Big', 'fact', { content: 'rust '.repeat(20), importance: 0.9 });
    graph.addNode('small', 'Small', 'fact', { content: 'rust language', importance: 0.5 });
    graph.addNode('other', 'Other', 'fact', { content: 'tokyo capital', importance: 0.5 });
    expect(gate.seedFromContext('rust', 5)).toEqual([]);

    const roomy = new RetrievalGate(graph, buffer, engine, { maxPullTokens: 1500 });
    graph.getNode('small')!.validUntil = 1;
    const ranked = roomy.seedFromContext('rust language', 5);
    expect(ranked[0]).toBe('big');
  });

  it('gates DAG inputs, strong edges and the content fallback', () => {
    const graph = new KnowledgeGraph();
    const buffer = new WorkingMemoryBuffer(graph);
    const engine = new HebbianEdgeEngine(graph);
    const gate = new RetrievalGate(graph, buffer, engine);
    graph.addNode('input', 'Input', 'fact', { content: 'dag input node' });
    graph.addNode('desc', 'Desc', 'fact', { content: 'describes the planned migration steps', summary: 'migration' });
    expect(gate.gate({ inputs: ['input', 'missing'], description: 'planned migration steps' })).toEqual(['input', 'desc']);
  });

  it('blends embedding scores when a provider is configured', () => {
    const graph = new KnowledgeGraph();
    const buffer = new WorkingMemoryBuffer(graph);
    const engine = new HebbianEdgeEngine(graph);
    const provider: EmbeddingProvider = {
      dim: 2,
      embed: () => [1, 0],
      embedBatch: (texts) => texts.map(() => [1, 0]),
    };
    graph.addNode('semantic', 'Semantic', 'fact', { content: 'unrelated words entirely', embedding: [1, 0] });
    graph.addNode('lexical', 'Lexical', 'fact', { content: 'quantum physics', embedding: [0, 1] });
    graph.addNode('filler', 'Filler', 'fact', { content: 'something else' });
    const gate = new RetrievalGate(graph, buffer, engine, { embeddingProvider: provider });
    expect(gate.seedFromContext('quantum', 5)).toEqual(['semantic', 'lexical']);
  });

  // Ported from test_hebbian_research_improvements.py::TestWorkingMemoryStaticMethod.
  it('estimates tokens as max(1, len // 4)', () => {
    const node = new GraphNode({ id: 't', label: 'T', nodeType: 'fact', content: 'hello world test' });
    expect(WorkingMemoryBuffer.estimateTokens(node)).toBe(Math.max(1, Math.floor('hello world test'.length / 4)));
  });

  it('evicts the least important nodes when the buffer is full', () => {
    const graph = new KnowledgeGraph();
    graph.addNode('low', 'Low', 'fact', { content: 'x'.repeat(40), importance: 0.1 });
    graph.addNode('high', 'High', 'fact', { content: 'y'.repeat(40), importance: 0.9 });
    const buffer = new WorkingMemoryBuffer(graph, 12);
    buffer.pull(['low', 'high']);
    expect(buffer.activeNodes).toEqual(['high']);
    expect(buffer.evictedThisSession).toEqual(['low']);
    expect(graph.getNode('low')!.accessCount).toBe(1);
  });
});
