import { describe, expect, it } from 'vitest';
import { HebbianEdgeEngine } from '@/marketplace/hebbian/hebbian-engine';
import { IntrospectionEngine } from '@/marketplace/hebbian/introspection';
import { KnowledgeGraph } from '@/marketplace/hebbian/knowledge-graph';
import { buildPersonalityPrompt, PersonalitySynthesizer } from '@/marketplace/hebbian/personality';
import { freshPersistence } from '@test/marketplace/routes/hebbian/helpers';

/**
 * Port of the non-live parts of agent/tests/test_hebbian_integration.py. The
 * original skipped every test unless an LM Studio embedding model answered,
 * because `_build_multi_domain_graph` stored real embeddings on the nodes. But
 * IntrospectionEngine and PersonalitySynthesizer never read embeddings (pure
 * topology), so the graph is built here without them (the original's
 * `provider=None` path) and every assertion means the same. Verified against
 * the Python original with the skip removed and no provider: the same tests
 * pass, and the frontier test fails there too (see below).
 */
const NODES: Record<string, [string, string, string]> = {
  // Systems domain (5 nodes)
  sys_ownership: ['Rust Ownership Model', 'Each value has exactly one owner. When the owner goes out of scope the value is dropped. This prevents double-free bugs.', 'systems'],
  sys_borrowing: ['Rust Borrowing Rules', 'You can have either one mutable reference or any number of immutable references. References must always be valid.', 'systems'],
  sys_lifetimes: ['Rust Lifetime Annotations', 'Lifetimes are a way of telling the compiler how long references are valid. They prevent dangling references.', 'systems'],
  sys_memory: ['Memory Safety Without GC', 'Rust achieves memory safety without garbage collection through ownership and borrowing checked at compile time.', 'systems'],
  sys_concurrency: ['Fearless Concurrency', "Rust's ownership system prevents data races at compile time. Send and Sync traits mark safe cross-thread types.", 'systems'],
  // Database domain (5 nodes)
  db_btree: ['B-Tree Index Structure', 'B-trees are balanced search trees used in database indexes. Each node contains sorted keys and child pointers.', 'database'],
  db_wal: ['Write-Ahead Logging', 'WAL ensures durability by writing changes to a log before applying them. Recovery replays the log after crashes.', 'database'],
  db_mvcc: ['Multi-Version Concurrency Control', 'MVCC allows concurrent reads without blocking writes. Each transaction sees a snapshot of the database.', 'database'],
  db_sharding: ['Database Sharding Strategies', 'Horizontal partitioning distributes rows across multiple servers based on a shard key for scalability.', 'database'],
  db_replication: ['Database Replication', 'Leader-follower replication copies data to read replicas. Consensus protocols like Raft ensure consistency.', 'database'],
  // Web domain (5 nodes)
  web_http2: ['HTTP/2 Protocol', 'HTTP/2 introduces multiplexed streams, header compression, and server push over a single TCP connection.', 'web'],
  web_websocket: ['WebSocket Protocol', 'WebSocket provides full-duplex communication over a single persistent TCP connection for real-time data.', 'web'],
  web_cors: ['Cross-Origin Resource Sharing', 'CORS is a security mechanism that restricts HTTP requests from different origins using preflight checks.', 'web'],
  web_csp: ['Content Security Policy', 'CSP prevents XSS by specifying allowed sources for scripts, styles, and other resources via HTTP headers.', 'web'],
  web_tls: ['TLS Handshake', 'TLS 1.3 reduces handshake to one round trip. Establishes symmetric encryption after key exchange and certificate verification.', 'web'],
};

/** `_build_multi_domain_graph(provider=None)`: 15 nodes in 3 domains, strong intra-domain and weaker cross-domain edges. */
function buildMultiDomainGraph(): KnowledgeGraph {
  const g = new KnowledgeGraph();
  const engine = new HebbianEdgeEngine(g);
  const groups = new Map<string, string[]>();
  for (const [id, [label, content, domain]] of Object.entries(NODES)) {
    const node = g.addNode(id, label, 'fact', { content, importance: 0.8, attributes: { domain } });
    // Introspection reads the domain from metadata, not attributes
    node.metadata.domain = domain;
    groups.set(domain, [...(groups.get(domain) ?? []), id]);
  }
  for (const ids of groups.values()) for (let i = 0; i < 10; i++) engine.strengthen(ids, true, 'analysis');
  // Cross-domain edges (weaker: 3 strengthen ops vs 10 intra-domain)
  for (let i = 0; i < 3; i++) {
    engine.strengthen(['sys_memory', 'db_mvcc'], true, 'comparison');
    engine.strengthen(['web_tls', 'sys_concurrency'], true, 'synthesis');
  }
  return g;
}

describe('introspection on the multi-domain graph', () => {
  it('domain profiles reflect the graph structure', () => {
    const model = new IntrospectionEngine(buildMultiDomainGraph()).computeSelfModel();
    expect(model.profiles.size, `Expected 3+ domain profiles, got ${[...model.profiles.keys()]}`).toBeGreaterThanOrEqual(3);
    for (const [domain, profile] of model.profiles) {
      expect(profile.proficiency, `Domain '${domain}' has zero proficiency despite having nodes`).toBeGreaterThan(0);
    }
    const t = model.tendencies;
    expect(t.depth_vs_breadth).toBeGreaterThanOrEqual(-1);
    expect(t.depth_vs_breadth).toBeLessThanOrEqual(1);
    expect(t.theoretical_vs_practical).toBeGreaterThanOrEqual(-1);
    expect(t.theoretical_vs_practical).toBeLessThanOrEqual(1);
    expect(t.confidence_calibration).toBeGreaterThanOrEqual(0);
    expect(t.confidence_calibration).toBeLessThanOrEqual(1);
    expect(t.novelty_seeking).toBeGreaterThanOrEqual(0);
    expect(t.novelty_seeking).toBeLessThanOrEqual(1);
  });

  // Fails on the original too, with or without LM Studio (introspection never reads the
  // embeddings): every node of this graph has at most one outgoing edge above 0.3, so all
  // 15 domain nodes are "isolated" and the frontier's 10-entry cap (introspection.py:463,
  // introspection.ts isolated.slice(0, 10)) leaves the 16th node out.
  it.fails('the knowledge frontier finds an isolated node', () => {
    const g = buildMultiDomainGraph();
    const iso = g.addNode('isolated_node', 'Quantum Computing Basics', 'fact', {
      content: 'Qubits use superposition and entanglement for parallel computation.',
      importance: 0.9,
      attributes: { domain: 'quantum' },
    });
    iso.metadata.domain = 'quantum';
    const isolated = new IntrospectionEngine(g).computeSelfModel().frontier.isolated_high_value;
    expect(isolated, `Isolated node not found in the frontier. Got: ${isolated}`).toContain('isolated_node');
  });

  it('the skill matrix tracks task types', () => {
    const model = new IntrospectionEngine(buildMultiDomainGraph()).computeSelfModel();
    if (model.skills.length) {
      const taskTypes = new Set(model.skills.map((s) => s.task_type));
      expect(taskTypes.has('analysis'), `Expected 'analysis' in skill types, got: ${[...taskTypes]}`).toBe(true);
    }
  });
});

describe('behavioral engine on the multi-domain graph', () => {
  // Skipped: research_agent/hebbian/behavioral.py (BehavioralEngine) is not ported; the
  // server never used it.
  it.skip('primes prefer strong-domain nodes (BehavioralEngine not ported)', () => undefined);
});

describe('personality on the multi-domain graph', () => {
  it('the description is meaningful', () => {
    const model = new IntrospectionEngine(buildMultiDomainGraph()).computeSelfModel();
    const snapshot = new PersonalitySynthesizer().synthesize(model);
    expect(snapshot.description.length, `Description too short: ${snapshot.description}`).toBeGreaterThan(50);
    expect(snapshot.strengths.length, 'No strengths identified').toBeGreaterThanOrEqual(1);
    expect(snapshot.reasoning_style, 'Empty reasoning style').toBeTruthy();
    const lower = snapshot.description.toLowerCase();
    expect(
      ['systems', 'database', 'web'].some((d) => lower.includes(d)),
      `Description doesn't reference any expected domain: ${snapshot.description}`,
    ).toBe(true);
  });

  it('the personality prompt is usable', () => {
    const model = new IntrospectionEngine(buildMultiDomainGraph()).computeSelfModel();
    const prompt = buildPersonalityPrompt(new PersonalitySynthesizer().synthesize(model));
    expect(prompt.length, `Prompt too short: ${prompt.length} chars`).toBeGreaterThan(100);
    expect(prompt.toLowerCase().includes('strengths') || prompt.toLowerCase().includes('strong'), "Prompt doesn't mention strengths").toBe(true);
  });
});

describe('persistence round trip', () => {
  it('the personality survives persistence', async () => {
    const g = buildMultiDomainGraph();
    const synth = new PersonalitySynthesizer();
    const model1 = new IntrospectionEngine(g).computeSelfModel();
    const snap1 = synth.synthesize(model1);

    const persistence = await freshPersistence();
    await persistence.saveGraph(g);
    const g2 = await persistence.loadGraph();
    const model2 = new IntrospectionEngine(g2).computeSelfModel();
    const snap2 = synth.synthesize(model2);

    expect(model2.profiles.size, 'Domain count changed').toBe(model1.profiles.size);
    // Float precision may vary slightly across the round trip
    expect(Math.abs(model1.tendencies.depth_vs_breadth - model2.tendencies.depth_vs_breadth)).toBeLessThan(0.01);
    expect(Math.abs(model1.tendencies.novelty_seeking - model2.tendencies.novelty_seeking)).toBeLessThan(0.01);
    // The description must be deterministic across persistence
    expect(snap2.description, 'Personality changed after persistence').toBe(snap1.description);
  });
});
