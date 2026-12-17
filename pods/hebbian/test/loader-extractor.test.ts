import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { buildExtractionPrompt, KnowledgeExtractor } from '@/graph/extractor';
import { KnowledgeGraph, RelationType } from '@/graph/knowledge-graph';
import { KnowledgeLoader, relationFromString } from '@/graph/loader';

// Ported from test_hebbian_research_improvements.py::TestLoaderStaticMethods.
describe('KnowledgeLoader', () => {
  it('adds a node without an instance', () => {
    const graph = new KnowledgeGraph();
    const node = KnowledgeLoader.addNode(graph, 'test_node', 'Test', 'Test content', 'test_domain');
    expect(node.id).toBe('test_node');
    expect(node.metadata.domain).toBe('test_domain');
    expect(node.summary).toBe('Test');
  });

  it('removes a node without an instance', () => {
    const graph = new KnowledgeGraph();
    graph.addNode('del_me', 'Delete Me', 'fact', { content: 'bye' });
    graph.addNode('keep', 'Keep', 'fact');
    graph.addEdge('keep', 'del_me', RelationType.RELATED_TO, { bidirectional: true });
    expect(KnowledgeLoader.removeNode(graph, 'del_me')).toBe(true);
    expect(graph.nodes.has('del_me')).toBe(false);
    expect(graph.edges).toEqual([]);
    expect(graph.outgoingEdges.get('keep')).toEqual([]);
    expect(KnowledgeLoader.removeNode(graph, 'del_me')).toBe(false);
  });

  it('parses edges without an instance', () => {
    const edges = KnowledgeLoader.parseEdges('REQUIRES:node_a, ENABLES:node_b, bogus, weird:node_c');
    expect(edges).toEqual([
      [RelationType.REQUIRES, 'node_a'],
      [RelationType.ENABLES, 'node_b'],
      [RelationType.RELATED_TO, 'node_c'],
    ]);
  });

  it('maps relation strings and rejects non-strings like Python', () => {
    expect(relationFromString('depends_on')).toBe('depends_on');
    expect(relationFromString('whatever')).toBe('related_to');
    expect(() => relationFromString(3)).toThrow("'int' object has no attribute 'upper'");
  });

  it('adds bidirectional edges only to existing targets', () => {
    const graph = new KnowledgeGraph();
    graph.addNode('target', 'Target', 'fact');
    KnowledgeLoader.addNode(graph, 'new', 'New', 'content', 'd', {
      edges: [
        ['CAUSES', 'target'],
        ['CAUSES', 'missing'],
      ],
    });
    expect(graph.edges.map((edge) => [edge.sourceId, edge.targetId, edge.relationType, edge.weight])).toEqual([
      ['new', 'target', 'causes', 0.5],
      ['target', 'new', 'causes', 0.5],
    ]);
  });

  it('loads a directory of markdown knowledge files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hebbian-md-'));
    try {
      writeFileSync(
        join(dir, 'rust_basics.md'),
        [
          '## Ownership',
          '- importance: 0.9',
          '- edges: REQUIRES:borrowing',
          'Each value has one owner.',
          '',
          '## Borrowing',
          '- summary: refs',
          'References borrow values.',
        ].join('\r\n'),
      );
      writeFileSync(join(dir, 'other.md'), '# Systems\n## Memory Safety\nNo dangling pointers.\n');
      writeFileSync(join(dir, 'ignored.txt'), '## Nope');
      const graph = new KnowledgeLoader().loadDirectory(dir);
      expect([...graph.nodes.keys()]).toEqual(['memory_safety', 'ownership', 'borrowing']);
      expect(graph.getNode('ownership')!.importance).toBe(0.9);
      expect(graph.getNode('ownership')!.metadata.domain).toBe('Rust Basics');
      expect(graph.getNode('memory_safety')!.metadata.domain).toBe('Systems');
      expect(graph.getNode('borrowing')!.summary).toBe('refs');
      expect(graph.getEdges('ownership', 'borrowing')[0].relationType).toBe('requires');
      expect(graph.getEdges('borrowing', 'ownership')).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('KnowledgeExtractor', () => {
  it('keeps the extraction prompt verbatim', () => {
    const prompt = buildExtractionPrompt('(no existing nodes)', 'What is Rust?', 'A language.');
    expect(prompt.startsWith('You just answered a question using knowledge from a graph database.\n')).toBe(true);
    expect(prompt).toContain('## Existing knowledge (already in graph):\n(no existing nodes)\n\n## Question asked:\nWhat is Rust?');
    expect(prompt).toContain('[\n  {\n    "id": "snake_case_id",');
    expect(prompt).toContain('"edges": [["RELATED_TO", "existing_node_id"]]\n  }\n]');
    expect(prompt.endsWith('Return [] if no genuinely new knowledge was produced.')).toBe(true);
  });

  it('validates the model response', () => {
    expect(KnowledgeExtractor.parseResponse('```json\n[{"id": "a", "content": "x"}]\n```')).toEqual([{ id: 'a', content: 'x' }]);
    expect(KnowledgeExtractor.parseResponse('not json')).toEqual([]);
    expect(KnowledgeExtractor.parseResponse('{"id": "a", "content": "x"}')).toEqual([]);
    expect(KnowledgeExtractor.parseResponse('[{"id": "a"}, "text", {"id": "b", "content": "y"}]')).toEqual([
      { id: 'b', content: 'y' },
    ]);
  });

  it('adds new facts, links them and skips duplicates and existing ids', async () => {
    const graph = new KnowledgeGraph();
    KnowledgeLoader.addNode(graph, 'rust_lang', 'Rust Language', 'Rust is a systems programming language', 'tech');
    KnowledgeLoader.addNode(graph, 'tokyo', 'Tokyo', 'Tokyo is the capital of Japan', 'geo');
    const llm = vi.fn(async () =>
      JSON.stringify([
        {
          id: 'borrow_checker',
          label: 'Borrow Checker',
          content: 'The borrow checker enforces ownership rules in rust programs.',
          summary: 'Ownership enforcement',
          importance: '0.8',
          edges: [
            ['REQUIRES', 'tokyo'],
            ['REQUIRES', 'missing'],
            'bad',
          ],
        },
        { id: 'tokyo', content: 'already there' },
        { id: 'dup', content: 'Rust is a systems programming language', summary: '' },
        { id: '', content: 'no id' },
      ]),
    );
    const extractor = new KnowledgeExtractor(graph, new KnowledgeLoader(), llm);
    const newIds = await extractor.extract('What is the borrow checker?', 'It enforces ownership.', ['rust_lang', 'tokyo']);

    expect(newIds).toEqual(['borrow_checker']);
    const prompt = (llm.mock.calls[0] as unknown as [string])[0];
    expect(prompt).toContain('- [rust_lang] Rust Language\n- [tokyo] Tokyo');
    const node = graph.getNode('borrow_checker')!;
    expect(node.importance).toBe(0.8);
    expect(node.metadata.domain).toBe('Learned');
    expect(node.summary).toBe('Ownership enforcement');
    // Explicit edge to tokyo plus the label heuristic for "Rust Language" (the word "rust" appears).
    expect(graph.getEdges('borrow_checker').map((edge) => [edge.targetId, edge.relationType])).toEqual([
      ['tokyo', 'requires'],
      ['rust_lang', 'related_to'],
    ]);
  });

  it('returns nothing when the model gives nothing usable', async () => {
    const graph = new KnowledgeGraph();
    const extractor = new KnowledgeExtractor(graph, new KnowledgeLoader(), async () => '[]');
    expect(await extractor.extract('q', 'a', [])).toEqual([]);
    expect(graph.nodes.size).toBe(0);
  });
});
