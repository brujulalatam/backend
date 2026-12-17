import { describe, expect, it } from 'vitest';
import { HebbianEdgeEngine } from '@/marketplace/hebbian/hebbian-engine';
import { KnowledgeLoader } from '@/marketplace/hebbian/loader';
import { freshPersistence, makeSystem, nodesOnly } from '@test/marketplace/routes/hebbian/helpers';

/**
 * Port of agent/tests/test_hebbian_session_continuity.py: associations learned
 * in one session, saved and reloaded (GraphPersistence on pg-mem instead of a
 * temporary SQLite file), should improve retrieval in the next one.
 *
 * Two of the three tests FAIL ON THE PYTHON ORIGINAL TOO (run against
 * research_agent/hebbian with pytest: 0 Hebbian-exclusive results, and 20%
 * recall with memory vs 20% without). The port reproduces the same numbers, so
 * they are kept as `it.fails`: they turn red if the memory starts delivering
 * cross-session recall, which is the cue to make them plain tests again. This
 * is the measurement behind the EXPERIMENTAL note in hebbian/knowledge-graph.ts.
 */
describe('session continuity', () => {
  // Fails on the original too (test_hebbian_session_continuity.py:101: 0 exclusive results).
  it.fails('session 1 edges let session 2 retrieve what TF-IDF alone cannot', async () => {
    const persistence = await freshPersistence();
    const { g: g1, engine: engine1, loader: loader1 } = makeSystem();
    const fact = { nodeType: 'fact' };
    loader1.addNode(
      g1,
      'ownership_model',
      'Ownership Model',
      'Each value in the program has exactly one owner variable. When the owner goes out of scope, the value is dropped automatically.',
      'systems',
      { ...fact, importance: 0.8 },
    );
    loader1.addNode(
      g1,
      'borrow_checker',
      'Borrow Checker',
      'Static analysis at compile time ensures references do not outlive the data they point to, preventing dangling pointers.',
      'systems',
      { ...fact, importance: 0.8 },
    );
    loader1.addNode(
      g1,
      'raii_pattern',
      'RAII Pattern',
      'Resource acquisition is initialization. Destructors run automatically when objects leave scope, ensuring cleanup without manual free calls.',
      'systems',
      { ...fact, importance: 0.7 },
    );
    loader1.addNode(
      g1,
      'lifetime_annotations',
      'Lifetime Annotations',
      'Explicit lifetime parameters let the compiler verify that references remain valid for their entire usage span.',
      'systems',
      { ...fact, importance: 0.6 },
    );
    // Bridge concept to the session 2 query
    loader1.addNode(
      g1,
      'memory_safety',
      'Compile-Time Memory Safety',
      'Guaranteeing absence of use-after-free, double-free, and dangling pointers without runtime garbage collection overhead.',
      'systems',
      { nodeType: 'concept', importance: 0.9 },
    );
    const session1Active = ['ownership_model', 'borrow_checker', 'raii_pattern', 'lifetime_annotations', 'memory_safety'];
    for (let i = 0; i < 5; i++) engine1.strengthen(session1Active, true);
    await persistence.saveGraph(g1);

    const g2 = await persistence.loadGraph();
    const { gate: gate2 } = makeSystem(g2);
    // The query avoids "Rust", "ownership", "borrow checker"
    const query = 'How to prevent memory leaks and dangling pointers in systems code without garbage collection';
    const withHebbian = gate2.seedFromContext(query, 5);
    // Control: same nodes, no Hebbian edges
    const withoutHebbian = makeSystem(nodesOnly(g2)).gate.seedFromContext(query, 5);

    const exclusive = withHebbian.filter((id) => !withoutHebbian.includes(id));
    expect(exclusive.length, 'Hebbian edges from session 1 added nothing to session 2 retrieval: no cross-session learning').toBeGreaterThan(0);
  });

  it('learning accumulates across three sessions', async () => {
    const persistence = await freshPersistence();
    const { g: g1, engine: engine1, loader: loader1 } = makeSystem();
    loader1.addNode(g1, 'concurrency', 'Fearless Concurrency', 'Thread safety guaranteed at compile time without runtime locks', 'systems', {
      nodeType: 'fact',
      importance: 0.7,
    });
    loader1.addNode(g1, 'send_sync', 'Send and Sync Traits', 'Marker traits that indicate thread-safe data transfer and sharing', 'systems', {
      nodeType: 'fact',
      importance: 0.6,
    });
    for (let i = 0; i < 5; i++) engine1.strengthen(['concurrency', 'send_sync'], true);
    await persistence.saveGraph(g1);

    const g2 = await persistence.loadGraph();
    const engine2 = new HebbianEdgeEngine(g2);
    new KnowledgeLoader().addNode(
      g2,
      'data_race',
      'Data Race Prevention',
      'Eliminating concurrent mutable access through type system constraints',
      'systems',
      { nodeType: 'fact', importance: 0.8 },
    );
    for (let i = 0; i < 5; i++) engine2.strengthen(['send_sync', 'data_race'], true);
    await persistence.saveGraph(g2);

    const g3 = await persistence.loadGraph();
    const results = makeSystem(g3).gate.seedFromContext('fearless concurrency thread safety', 5);
    expect(results, 'Direct match not found').toContain('concurrency');
    expect(results, 'Session 1 edge (concurrency→send_sync) not preserved across sessions').toContain('send_sync');
  });

  // Fails on the original too (test_hebbian_session_continuity.py:217: With=20%, Without=20%).
  it.fails('session learning improves recall quantitatively', async () => {
    const persistence = await freshPersistence();
    const { g: g1, engine: engine1, loader: loader1 } = makeSystem();
    const facts: [string, string, string][] = [
      ['event_sourcing', 'Event Sourcing', 'Storing all state changes as an immutable sequence of events'],
      ['cqrs', 'CQRS Pattern', 'Separating read and write models for different optimization strategies'],
      ['eventual_consistency', 'Eventual Consistency', 'Distributed system property where replicas converge over time'],
      ['saga_pattern', 'Saga Pattern', 'Managing distributed transactions through compensating actions'],
      ['domain_events', 'Domain Events', 'Publishing business-significant occurrences for loose coupling between services'],
    ];
    for (const [id, label, content] of facts) loader1.addNode(g1, id, label, content, 'architecture', { nodeType: 'fact', importance: 0.7 });
    const allIds = facts.map((f) => f[0]);
    for (let i = 0; i < 5; i++) engine1.strengthen(allIds, true);
    await persistence.saveGraph(g1);

    const g2 = await persistence.loadGraph();
    // A paraphrase: expect Hebbian to surface event_sourcing / cqrs / domain_events
    const query = 'How to handle transactions across multiple microservices reliably';
    const resultsWith = makeSystem(g2).gate.seedFromContext(query, 5);
    const resultsWithout = makeSystem(nodesOnly(g2)).gate.seedFromContext(query, 5);

    const recall = (results: string[]) => results.filter((id) => allIds.includes(id)).length / allIds.length;
    expect(
      recall(resultsWith),
      `Hebbian didn't improve recall. With=${recall(resultsWith)}, Without=${recall(resultsWithout)}`,
    ).toBeGreaterThan(recall(resultsWithout));
  });
});
