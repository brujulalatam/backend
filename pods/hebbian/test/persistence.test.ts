import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { KnowledgeGraph, RelationType } from '@/graph/knowledge-graph';
import { GraphPersistence, type PgClientLike, usePostgres } from '@/graph/persistence';
import { type Dict } from '@/py';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hebbian-persist-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const sqliteEnv = {} as NodeJS.ProcessEnv;

function sampleGraph(): KnowledgeGraph {
  const graph = new KnowledgeGraph();
  graph.addNode('a', 'A', 'fact', { content: 'Node A', importance: 0.8, pinned: true, attributes: { k: 1 } });
  graph.addNode('b', 'B', 'fact', { content: 'Node B', embedding: Float32Array.from([0.5, -1.25, 3]) });
  graph.getNode('a')!.metadata = { domain: 'Research', source_url: '' };
  const edge = graph.addEdge('a', 'b', RelationType.RELATED_TO, { weight: 0.7, bidirectional: true });
  edge.coActivations = 3;
  edge.successByTaskType = { research: [5, 8], analysis: [3, 3] };
  return graph;
}

describe('GraphPersistence (SQLite)', () => {
  it('round-trips nodes, edges, embeddings and success_by_task_type', async () => {
    const persistence = await GraphPersistence.open(join(dir, 'test.db'), { env: sqliteEnv });
    expect(persistence.pg).toBe(false);
    await persistence.saveGraph(sampleGraph());
    const loaded = await persistence.loadGraph();

    expect([...loaded.nodes.keys()]).toEqual(['a', 'b']);
    const a = loaded.getNode('a')!;
    expect(a).toMatchObject({ content: 'Node A', importance: 0.8, pinned: true, attributes: { k: 1 } });
    expect(a.metadata).toEqual({ domain: 'Research', source_url: '' });
    expect(Array.from(loaded.getNode('b')!.embedding!)).toEqual([0.5, -1.25, 3]);
    const edges = loaded.getEdges('a', 'b');
    expect(edges).toHaveLength(1);
    // Each direction is its own row and loads back with bidirectional=False, as in the Python loader.
    expect(edges[0]).toMatchObject({ weight: 0.7, coActivations: 3, bidirectional: false });
    expect(edges[0].successByTaskType).toEqual({ research: [5, 8], analysis: [3, 3] });
    expect(loaded.getEdges('b', 'a')).toHaveLength(1);
  });

  it('updates edge weights in place', async () => {
    const persistence = await GraphPersistence.open(join(dir, 'test.db'), { env: sqliteEnv });
    const graph = new KnowledgeGraph();
    graph.addNode('x', 'X', 'fact', { content: 'Node X' });
    graph.addNode('y', 'Y', 'fact', { content: 'Node Y' });
    const edge = graph.addEdge('x', 'y', RelationType.RELATED_TO, { weight: 0.5 });
    await persistence.saveGraph(graph);
    edge.weight = 0.9;
    edge.successByTaskType = { coding: [10, 12] };
    await persistence.updateEdgeWeights([edge]);
    const loaded = (await persistence.loadGraph()).getEdges('x', 'y')[0];
    expect(loaded.weight).toBeCloseTo(0.9);
    expect(loaded.successByTaskType).toEqual({ coding: [10, 12] });
  });

  it('migrates an old schema in place', async () => {
    const path = join(dir, 'old.db');
    const db = new DatabaseSync(path);
    db.exec(`CREATE TABLE nodes (id TEXT PRIMARY KEY, label TEXT NOT NULL, node_type TEXT NOT NULL,
      attributes TEXT DEFAULT '{}', embedding BLOB, created_at REAL DEFAULT 0.0, updated_at REAL DEFAULT 0.0,
      metadata TEXT DEFAULT '{}', content TEXT DEFAULT '', summary TEXT DEFAULT '', importance REAL DEFAULT 0.5,
      access_count INTEGER DEFAULT 0, last_accessed REAL DEFAULT 0.0, pinned INTEGER DEFAULT 0)`);
    db.exec(`CREATE TABLE edges (source_id TEXT NOT NULL, target_id TEXT NOT NULL, relation_type TEXT NOT NULL,
      weight REAL DEFAULT 1.0, confidence REAL DEFAULT 1.0, bidirectional INTEGER DEFAULT 0, context TEXT DEFAULT '{}',
      metadata TEXT DEFAULT '{}', co_activations INTEGER DEFAULT 0, successful_co_activations INTEGER DEFAULT 0,
      last_strengthened REAL DEFAULT 0.0, last_decayed REAL DEFAULT 0.0)`);
    db.close();

    const persistence = await GraphPersistence.open(path, { env: sqliteEnv });
    const graph = new KnowledgeGraph();
    graph.addNode('m', 'M', 'fact', { content: 'Migrate test', validUntil: 5 });
    graph.addNode('n', 'N', 'fact', { content: 'Migrate test 2' });
    graph.addEdge('m', 'n', RelationType.RELATED_TO, { weight: 0.3 }).successByTaskType = { test: [1, 1] };
    await persistence.saveGraph(graph);
    const loaded = await persistence.loadGraph();
    expect(loaded.getEdges('m', 'n')[0].successByTaskType).toEqual({ test: [1, 1] });
    expect(loaded.getNode('m')!.validUntil).toBe(5);
  });

  it('stores metadata key/value pairs', async () => {
    const persistence = await GraphPersistence.open(join(dir, 'meta.db'), { env: sqliteEnv });
    expect(await persistence.getMetadata('k')).toBeNull();
    await persistence.setMetadata('k', 'v1');
    await persistence.setMetadata('k', 'v2');
    expect(await persistence.getMetadata('k')).toBe('v2');
  });

  it('exports and imports versioned JSON', async () => {
    const persistence = await GraphPersistence.open(join(dir, 'x.db'), { env: sqliteEnv });
    const graph = sampleGraph();
    graph.addNode('ep', 'Episode', 'episode');
    const path = join(dir, 'export.json');
    persistence.exportGraph(graph, path, { domain: 'tests' });
    const [imported, metadata] = GraphPersistence.importGraph(path);
    expect([...imported.nodes.keys()]).toEqual(['a', 'b']);
    expect(imported.edges).toHaveLength(2);
    expect(metadata.provenance).toEqual({ domain: 'tests', description: '', author: '' });
  });
});

class FakePgClient implements PgClientLike {
  static log: Array<{ text: string; values?: unknown[] }> = [];
  static tables: Record<string, Dict[]> = { hebbian_nodes: [], hebbian_edges: [] };
  static ended = 0;

  async connect(): Promise<void> {}

  async query(text: string, values?: unknown[]): Promise<{ rows: Dict[] }> {
    FakePgClient.log.push({ text, values });
    if (text.includes('information_schema.columns')) return { rows: [] };
    const select = /SELECT \* FROM (\w+)/.exec(text);
    if (select) return { rows: FakePgClient.tables[select[1]] ?? [] };
    return { rows: [] };
  }

  async end(): Promise<void> {
    FakePgClient.ended += 1;
  }
}

describe('GraphPersistence (Postgres)', () => {
  const env = { DATABASE_URL: 'postgres://user:pw@db/hebbian' } as NodeJS.ProcessEnv;
  const factory = () => new FakePgClient();

  beforeEach(() => {
    FakePgClient.log = [];
    FakePgClient.ended = 0;
    FakePgClient.tables = { hebbian_nodes: [], hebbian_edges: [] };
  });

  it('is selected by postgres:// and postgresql:// URLs only', () => {
    expect(usePostgres({ DATABASE_URL: 'postgresql://x' } as NodeJS.ProcessEnv)).toBe(true);
    expect(usePostgres({ DATABASE_URL: 'postgres://x' } as NodeJS.ProcessEnv)).toBe(true);
    expect(usePostgres({ DATABASE_URL: 'mysql://x' } as NodeJS.ProcessEnv)).toBe(false);
    expect(usePostgres({} as NodeJS.ProcessEnv)).toBe(false);
  });

  it('creates the hebbian_* tables and saves in one transaction', async () => {
    const persistence = await GraphPersistence.open(join(dir, 'unused.db'), { env, pgClientFactory: factory });
    expect(persistence.pg).toBe(true);
    const ddl = FakePgClient.log.map((entry) => entry.text).join('\n');
    expect(ddl).toContain('CREATE TABLE IF NOT EXISTS hebbian_nodes');
    expect(ddl).toContain('CREATE TABLE IF NOT EXISTS hebbian_edges');
    expect(ddl).toContain('CREATE TABLE IF NOT EXISTS hebbian_metadata');

    FakePgClient.log = [];
    await persistence.saveGraph(sampleGraph());
    const texts = FakePgClient.log.map((entry) => entry.text.trim().split(/\s+/).slice(0, 3).join(' '));
    expect(texts[0]).toBe('BEGIN');
    expect(texts[1]).toBe('DELETE FROM hebbian_nodes');
    expect(texts[2]).toBe('DELETE FROM hebbian_edges');
    expect(texts.filter((text) => text === 'INSERT INTO hebbian_nodes')).toHaveLength(2);
    expect(texts.filter((text) => text === 'INSERT INTO hebbian_edges')).toHaveLength(2);
    expect(texts[texts.length - 1]).toBe('COMMIT');
    const nodeInsert = FakePgClient.log.find((entry) => entry.text.includes('INSERT INTO hebbian_nodes'))!;
    expect(nodeInsert.text).toContain('$15');
    expect(nodeInsert.values?.[0]).toBe('a');
    expect(nodeInsert.values?.[13]).toBe(1);
    expect(FakePgClient.log.find((entry) => entry.text.includes('INSERT INTO hebbian_edges'))!.text).toContain(
      'ON CONFLICT (source_id, target_id, relation_type) DO UPDATE SET',
    );
  });

  it('loads rows returned by Postgres', async () => {
    FakePgClient.tables.hebbian_nodes = [
      {
        id: 'p',
        label: 'P',
        node_type: 'fact',
        attributes: '{}',
        embedding: Buffer.from(Float32Array.from([1, 2]).buffer),
        created_at: 0,
        updated_at: 0,
        metadata: '{"domain": "x"}',
        content: 'pg node',
        summary: '',
        importance: 0.6,
        access_count: 2,
        last_accessed: 0,
        pinned: 0,
        valid_until: 0,
      },
    ];
    const persistence = await GraphPersistence.open(join(dir, 'unused.db'), { env, pgClientFactory: factory });
    const graph = await persistence.loadGraph();
    expect(graph.getNode('p')).toMatchObject({ content: 'pg node', importance: 0.6, accessCount: 2, metadata: { domain: 'x' } });
    expect(Array.from(graph.getNode('p')!.embedding!)).toEqual([1, 2]);
    expect(FakePgClient.ended).toBeGreaterThan(0);
  });
});
