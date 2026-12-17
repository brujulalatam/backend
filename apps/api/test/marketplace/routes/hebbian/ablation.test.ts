import { describe, expect, it } from 'vitest';
import { tfidfMostSimilar } from '@/marketplace/hebbian/similarity';
import { corpusOf, makeSystem } from '@test/marketplace/routes/hebbian/helpers';

/**
 * Port of agent/tests/test_hebbian_ablation.py: retrieval with vs without the
 * Hebbian edges (retrieval-gate.ts vs plain TF-IDF from similarity.ts).
 */
const ids = (pairs: [string, number][]) => pairs.map(([id]) => id);

describe('ablation: Hebbian edges add value beyond TF-IDF', () => {
  it('surfaces nodes TF-IDF cannot', () => {
    const { g, engine, gate, loader } = makeSystem();
    // Node A: matches the query via TF-IDF
    loader.addNode(g, 'rust_lang', 'Rust Language', 'Rust is a systems programming language focused on safety', 'tech', {
      nodeType: 'fact',
      importance: 0.8,
    });
    // Node B: semantically related but zero keyword overlap with "Rust"
    loader.addNode(
      g,
      'zero_cost',
      'Zero Cost Abstractions',
      'Compile-time guarantees without runtime overhead enable fearless concurrency',
      'tech',
      { nodeType: 'fact', importance: 0.7 },
    );
    for (let i = 0; i < 5; i++) engine.strengthen(['rust_lang', 'zero_cost'], true);

    const resultsWith = gate.seedFromContext('Rust programming language', 5);
    const tfidfOnly = ids(tfidfMostSimilar('Rust programming language', corpusOf(g), 5));

    expect(resultsWith, 'rust_lang not found with Hebbian').toContain('rust_lang');
    expect(tfidfOnly, 'rust_lang not found by TF-IDF').toContain('rust_lang');
    expect(tfidfOnly, 'zero_cost found by TF-IDF alone: test is invalid (keywords overlap)').not.toContain('zero_cost');
    expect(resultsWith, 'Hebbian failed to surface zero_cost despite a strong edge from rust_lang').toContain('zero_cost');
  });

  it('breaks a TF-IDF tie with the Hebbian edge', () => {
    const { g, engine, gate, loader } = makeSystem();
    loader.addNode(g, 'postgres', 'PostgreSQL Database', 'PostgreSQL is an advanced open-source relational database system', 'tech', {
      nodeType: 'fact',
      importance: 0.5,
    });
    loader.addNode(g, 'mysql', 'MySQL Database', 'MySQL is a popular open-source relational database management system', 'tech', {
      nodeType: 'fact',
      importance: 0.5,
    });
    loader.addNode(g, 'acid_txn', 'ACID Transactions', 'ACID compliance ensures reliable transaction processing', 'tech', {
      nodeType: 'fact',
      importance: 0.7,
    });
    for (let i = 0; i < 5; i++) engine.strengthen(['acid_txn', 'postgres'], true);

    const results = gate.seedFromContext('ACID compliant relational database system', 3);
    if (results.includes('postgres') && results.includes('mysql')) {
      const pgIdx = results.indexOf('postgres');
      const myIdx = results.indexOf('mysql');
      expect(pgIdx, `postgres (idx=${pgIdx}) should rank above mysql (idx=${myIdx}) due to the Hebbian boost`).toBeLessThan(myIdx);
    }
  });
});

describe('same-domain stress: 500 programming nodes', () => {
  it('Hebbian rescues retrieval when TF-IDF is ambiguous', () => {
    const { g, engine, gate, loader } = makeSystem();
    loader.addNode(
      g,
      'target',
      'Rust Borrow Checker Internals',
      'The borrow checker validates lifetime annotations and reference rules at compile time',
      'programming',
      { nodeType: 'fact', importance: 0.8 },
    );
    // 499 noise nodes all about programming, with overlapping vocabulary
    const languages = ['Python', 'Go', 'Java', 'C++', 'JavaScript', 'TypeScript', 'Kotlin', 'Swift'];
    const concepts = [
      'compiler', 'runtime', 'garbage collection', 'memory management', 'type system', 'concurrency',
      'error handling', 'testing', 'debugging', 'profiling', 'optimization', 'build system',
    ];
    for (let i = 0; i < 499; i++) {
      const lang = languages[i % languages.length] as string;
      const concept = concepts[i % concepts.length] as string;
      loader.addNode(
        g,
        `noise_${i}`,
        `${lang} ${concept}`,
        `${lang} provides ${concept} features for software development with compile time and runtime checks for safety and performance`,
        'programming',
        { nodeType: 'fact', importance: 0.3 },
      );
    }
    // Computed (and printed) by the original for information only.
    void tfidfMostSimilar('borrow checker compile time validation', corpusOf(g), 5);

    loader.addNode(
      g,
      'bridge',
      'Rust Compiler Pipeline',
      'The Rust compiler pipeline includes parsing, type checking, and code generation',
      'programming',
      { nodeType: 'fact', importance: 0.6 },
    );
    for (let i = 0; i < 5; i++) engine.strengthen(['bridge', 'target'], true);

    const resultsWith = gate.seedFromContext('Rust compiler pipeline checking', 5);
    expect(
      resultsWith.includes('bridge') || resultsWith.includes('target'),
      'Neither bridge nor target found with Hebbian in a 500-node same-domain graph',
    ).toBe(true);
  });
});

describe('true compositionality: zero-overlap chains', () => {
  it('surfaces B from A through the edge alone', () => {
    const { g, engine, gate, loader } = makeSystem();
    loader.addNode(g, 'alpha', 'Purple Elephants', 'Fictional purple elephants roaming the savanna at dusk', 'fiction', {
      nodeType: 'fact',
      importance: 0.7,
    });
    loader.addNode(g, 'beta', 'Quantum Tunneling', 'Particles passing through energy barriers via wave function probability', 'physics', {
      nodeType: 'fact',
      importance: 0.7,
    });
    loader.addNode(g, 'gamma', 'Sourdough Starter', 'Wild yeast fermentation culture for artisan bread baking', 'cooking', {
      nodeType: 'fact',
      importance: 0.7,
    });
    for (let i = 0; i < 10; i++) engine.strengthen(['alpha', 'beta'], true);
    for (let i = 0; i < 10; i++) engine.strengthen(['beta', 'gamma'], true);

    const results = gate.seedFromContext('purple elephants roaming savanna', 5);
    expect(results, 'Alpha (direct TF-IDF match) not found').toContain('alpha');
    expect(
      results,
      "Hebbian could not surface 'quantum tunneling' from 'purple elephants' despite a 10x strengthened edge",
    ).toContain('beta');
  });

  it('adds a node to the results that TF-IDF alone does not find', () => {
    const { g, engine, gate, loader } = makeSystem();
    loader.addNode(g, 'node_x', 'Crystalline Formations', 'Mineral crystal structures growing in underground caves', 'geology', {
      nodeType: 'fact',
      importance: 0.6,
    });
    loader.addNode(g, 'node_y', 'Jazz Improvisation', 'Musical spontaneous composition over harmonic chord progressions', 'music', {
      nodeType: 'fact',
      importance: 0.6,
    });
    const tfidfOnly = ids(tfidfMostSimilar('crystal formations in caves', corpusOf(g), 5));
    expect(tfidfOnly, 'Jazz found by TF-IDF: keywords overlap (test invalid)').not.toContain('node_y');

    for (let i = 0; i < 10; i++) engine.strengthen(['node_x', 'node_y'], true);
    const resultsWith = gate.seedFromContext('crystal formations in caves', 5);
    expect(
      resultsWith.includes('node_y') && !tfidfOnly.includes('node_y'),
      "Ablation failed: Hebbian didn't add node_y to the results despite a strong edge",
    ).toBe(true);
  });
});
