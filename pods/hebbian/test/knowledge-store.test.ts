import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RelationType } from '@/graph/knowledge-graph';
import { type ChatClient, ResearchKnowledgeStore } from '@/knowledge-store';

let dir: string;
const env = {} as NodeJS.ProcessEnv;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hebbian-store-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function store(name = 'test_knowledge.db'): Promise<ResearchKnowledgeStore> {
  return ResearchKnowledgeStore.create({ dbPath: join(dir, name), env });
}

function chatClient(content: string | null | Error) {
  const create = vi.fn(async () => {
    if (content instanceof Error) throw content;
    return { choices: [{ message: { content } }] };
  });
  return { client: { chat: { completions: { create } } } as ChatClient, create };
}

// Ported from tests/test_knowledge.py.
describe('ResearchKnowledgeStore', () => {
  it('stores a finding', async () => {
    const s = await store();
    const nodeId = await s.storeFinding('Python was created by Guido van Rossum', {
      sourceUrl: 'https://python.org',
      importance: 0.8,
    });
    expect(nodeId).toMatch(/^finding_\d+_[0-9a-f]{4}$/);
    expect(s.graph.getNode(nodeId)!.content).toContain('Guido');
  });

  it('searches an empty graph', async () => {
    expect((await store()).search('anything', 5)).toEqual([]);
  });

  it('finds stored findings', async () => {
    const s = await store();
    await s.storeFinding('Python is a programming language', { importance: 0.7 });
    await s.storeFinding('Rust is a systems programming language', { importance: 0.8 });
    await s.storeFinding('Tokyo is the capital of Japan', { importance: 0.5 });
    const results = s.search('programming language', 5);
    expect(results.length).toBeGreaterThanOrEqual(1);
    expect(results.map((r) => r.content).join(' ').toLowerCase()).toContain('programming');
    expect(Object.keys(results[0])).toEqual(['id', 'content', 'source', 'confidence', 'label']);
  });

  it('ingests without an LLM', async () => {
    const s = await store();
    expect(await s.ingest('What is Python?', 'Python is a high-level programming language.', [])).toEqual([]);
  });

  it('decays and prunes', async () => {
    const s = await store();
    expect(await s.decayAndPrune()).toEqual({ edges_decayed: 0, edges_pruned: 0 });
    const id1 = await s.storeFinding('Fact A');
    const id2 = await s.storeFinding('Fact B');
    s.graph.addEdge(id1, id2, RelationType.RELATED_TO, { weight: 0.3 });
    const result = await s.decayAndPrune();
    expect(Number.isInteger(result.edges_decayed)).toBe(true);
  });

  it('persists across instances', async () => {
    const s1 = await store('persist_test.db');
    await s1.storeFinding('Python is a programming language created by Guido', { importance: 0.9 });
    await s1.storeFinding('Tokyo is the capital city of Japan', { importance: 0.5 });
    const s2 = await store('persist_test.db');
    expect(s2.graph.nodes.size).toBe(2);
    expect(s2.search('programming language python', 5).length).toBeGreaterThanOrEqual(1);
  });

  it('stores finding metadata', async () => {
    const s = await store();
    const nodeId = await s.storeFinding('Test content', { sourceUrl: 'https://example.com', domain: 'Testing' });
    const node = s.graph.getNode(nodeId)!;
    expect(node.metadata.source_url).toBe('https://example.com');
    expect(node.metadata.domain).toBe('Testing');
    expect(node.nodeType).toBe('finding');
  });

  it('rejects non-text findings the way Python did', async () => {
    const s = await store();
    await expect(s.storeFinding(5)).rejects.toThrow("'int' object is not subscriptable");
    await expect(s.storeFinding(['a'])).rejects.toThrow("unhashable type: 'list'");
  });

  it('ingests facts extracted by the LLM and strengthens co-activated edges', async () => {
    const { client, create } = chatClient(
      JSON.stringify([
        { id: 'ownership', label: 'Ownership', content: 'Every value has a single owner variable.', importance: 0.7 },
        { id: 'drop', label: 'Drop', content: 'Values are dropped when the owner leaves scope.', importance: 0.6 },
      ]),
    );
    const s = await ResearchKnowledgeStore.create({
      dbPath: join(dir, 'llm.db'),
      llmBaseUrl: 'http://llm.test/v1',
      llmApiKey: 'key',
      llmModel: 'test-model',
      chatClient: client,
      env,
    });
    const newIds = await s.ingest('How does Rust manage memory?', 'Ownership and drop.', []);
    expect(newIds).toEqual(['ownership', 'drop']);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ model: 'test-model', temperature: 0, max_tokens: 512 }));
    const edge = s.graph.getEdges('ownership', 'drop')[0];
    expect(edge.coActivations).toBe(1);
    expect(edge.successfulCoActivations).toBe(1);

    const reloaded = await ResearchKnowledgeStore.create({ dbPath: join(dir, 'llm.db'), env });
    expect(reloaded.graph.nodes.size).toBe(2);
  });

  it('falls back to "[]" when the LLM fails and to llama-3.1-8b-instruct when no model is set', async () => {
    const failing = chatClient(new Error('boom'));
    const s = await ResearchKnowledgeStore.create({
      dbPath: join(dir, 'fail.db'),
      llmBaseUrl: 'http://llm.test/v1',
      llmApiKey: 'key',
      llmModel: '',
      chatClient: failing.client,
      env,
    });
    expect(await s.ingest('q', 'a')).toEqual([]);
    expect(failing.create).toHaveBeenCalledWith(expect.objectContaining({ model: 'llama-3.1-8b-instruct' }));
  });

  it('does not call the LLM without an API key', async () => {
    const { client, create } = chatClient('[]');
    const s = await ResearchKnowledgeStore.create({
      dbPath: join(dir, 'nokey.db'),
      llmBaseUrl: null,
      llmApiKey: null,
      chatClient: client,
      env,
    });
    await s.ingest('q', 'a');
    expect(create).not.toHaveBeenCalled();
  });
});
