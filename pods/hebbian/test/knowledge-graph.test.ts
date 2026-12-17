import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { KnowledgeGraph, RelationType, relationTypeFromValue } from '@/graph/knowledge-graph';

describe('KnowledgeGraph', () => {
  it('adds nodes and updates existing ones in place', () => {
    const graph = new KnowledgeGraph();
    const node = graph.addNode('a', 'A', 'fact', { content: 'first', importance: 0.7 });
    expect(node.summary).toBe('');
    const updated = graph.addNode('a', 'A2', 'concept', { content: '', summary: 'sum', importance: 0.3 });
    expect(updated).toBe(node);
    expect(node.label).toBe('A2');
    expect(node.content).toBe('first');
    expect(node.summary).toBe('sum');
    expect(node.importance).toBe(0.3);
    // nodes_by_type is not updated when the type changes, as in Python.
    expect(graph.getNodesByType('fact').map((n) => n.id)).toEqual(['a']);
  });

  it('adds edges, clamps their initial weight and mirrors bidirectional ones', () => {
    const graph = new KnowledgeGraph();
    graph.addNode('a', 'A', 'fact');
    graph.addNode('b', 'B', 'fact');
    const edge = graph.addEdge('a', 'b', RelationType.REQUIRES, { weight: 1.7, bidirectional: true });
    expect(edge.weight).toBe(1.0);
    expect(graph.edges).toHaveLength(2);
    expect(graph.edgeCount).toBe(2);
    expect(graph.getEdges('b', 'a')[0].relationType).toBe('requires');
    expect(graph.getNeighbors('a', null, 'both').map((n) => n.id)).toEqual(['b', 'b']);
    expect(graph.edgesByType.get(RelationType.REQUIRES)).toHaveLength(1);
    expect(() => graph.addEdge('a', 'missing', RelationType.RELATED_TO)).toThrow('Target node missing not found');
    expect(() => graph.addEdge('missing', 'a', RelationType.RELATED_TO)).toThrow('Source node missing not found');
  });

  it('finds paths, strong edges, statistics and stale nodes', () => {
    const graph = new KnowledgeGraph();
    for (const id of ['a', 'b', 'c']) graph.addNode(id, id.toUpperCase(), 'fact');
    graph.addEdge('a', 'b', RelationType.RELATED_TO, { weight: 0.9 });
    graph.addEdge('b', 'c', RelationType.RELATED_TO, { weight: 0.4 });
    expect(graph.findPath('a', 'c')?.map(([node]) => node.id)).toEqual(['a', 'b', 'c']);
    expect(graph.findPath('c', 'a')).toBeNull();
    expect(graph.getStrongEdges('a').map((edge) => edge.targetId)).toEqual(['b']);
    expect(graph.getStrongEdges('b')).toEqual([]);
    expect(graph.getStatistics()).toEqual({
      node_count: 3,
      edge_count: 2,
      node_types: { fact: 3 },
      relation_types: { related_to: 2 },
    });
    graph.getNode('a')!.validUntil = 1;
    expect(graph.getStaleNodes()[0]).toMatchObject({ node_id: 'a', reasons: ['expired'] });
  });

  it('rejects unknown relation types', () => {
    expect(relationTypeFromValue('causes')).toBe('causes');
    expect(() => relationTypeFromValue('nope')).toThrow("'nope' is not a valid RelationType");
  });

  // Ported from test_hebbian_introspection.py::TestGraphEdgeSerialization.
  it('persists success_by_task_type through to_dict and the JSON save/load round trip', () => {
    const graph = new KnowledgeGraph();
    graph.addNode('x', 'X', 'concept');
    graph.addNode('y', 'Y', 'concept');
    const edge = graph.addEdge('x', 'y', RelationType.RELATED_TO, { weight: 0.5 });
    edge.successByTaskType = { comparison: [3, 5], mechanism: [1, 2] };

    const data = edge.toDict();
    expect(data).toHaveProperty('success_by_task_type');
    expect((data.success_by_task_type as Record<string, number[]>).comparison).toEqual([3, 5]);

    const dir = mkdtempSync(join(tmpdir(), 'hebbian-graph-'));
    try {
      const path = join(dir, 'graph.json');
      graph.save(path);
      const loaded = new KnowledgeGraph();
      loaded.load(path);
      const edges = loaded.getEdges('x', 'y');
      expect(edges).toHaveLength(1);
      expect(edges[0].successByTaskType).toEqual({ comparison: [3, 5], mechanism: [1, 2] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
