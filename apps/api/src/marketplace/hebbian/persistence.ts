import type { Pool } from 'pg';
import { pyJsonDumps } from '@/marketplace/common/py';
import { KnowledgeGraph, relationType } from '@/marketplace/hebbian/knowledge-graph';
import type { GraphEdge } from '@/marketplace/hebbian/knowledge-graph';

/**
 * Hebbian graph persistence on Postgres (`hebbian_nodes`, `hebbian_edges`,
 * `hebbian_metadata`). Port of the Postgres half of
 * `research_agent.hebbian.persistence`; the SQLite half (local development
 * only) is not ported. The tables are created lazily by `ensureTables`, the
 * first time a store is opened, exactly as `GraphPersistence.__init__` did
 * (`_init_tables_pg` + `_migrate_tables_pg`): they are not part of
 * `marketplaceMigrations`, and a deployment that never opens the store never
 * gets them.
 *
 * Embeddings are stored as raw little-endian float32 bytes (numpy
 * `tobytes()`), and are read and written back unchanged, so rows the Python
 * service wrote survive a save from this one.
 * EXPERIMENTAL: see the note in `knowledge-graph.ts`.
 */
interface NodeRow {
  id: string;
  label: string;
  node_type: string;
  attributes: string;
  embedding: Buffer | null;
  created_at: number;
  updated_at: number;
  metadata: string;
  content: string;
  summary: string;
  importance: number;
  access_count: number;
  last_accessed: number;
  pinned: number;
  valid_until: number;
}

interface EdgeRow {
  source_id: string;
  target_id: string;
  relation_type: string;
  weight: number;
  confidence: number;
  context: string;
  metadata: string;
  co_activations: number;
  successful_co_activations: number;
  last_strengthened: number;
  last_decayed: number;
  success_by_task_type: string | null;
}

function toFloat32(bytes: Buffer): Float32Array {
  if (bytes.length % 4 !== 0) throw new Error('buffer size must be a multiple of element size');
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return new Float32Array(copy.buffer);
}

function fromFloat32(vector: Float32Array): Buffer {
  return Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);
}

const HEBBIAN_TABLES = [
  `CREATE TABLE IF NOT EXISTS hebbian_nodes (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    node_type TEXT NOT NULL,
    attributes TEXT DEFAULT '{}',
    embedding BYTEA,
    created_at DOUBLE PRECISION DEFAULT 0.0,
    updated_at DOUBLE PRECISION DEFAULT 0.0,
    metadata TEXT DEFAULT '{}',
    content TEXT DEFAULT '',
    summary TEXT DEFAULT '',
    importance DOUBLE PRECISION DEFAULT 0.5,
    access_count INTEGER DEFAULT 0,
    last_accessed DOUBLE PRECISION DEFAULT 0.0,
    pinned INTEGER DEFAULT 0,
    valid_until DOUBLE PRECISION DEFAULT 0.0
  )`,
  `CREATE TABLE IF NOT EXISTS hebbian_edges (
    source_id TEXT NOT NULL,
    target_id TEXT NOT NULL,
    relation_type TEXT NOT NULL,
    weight DOUBLE PRECISION DEFAULT 1.0,
    confidence DOUBLE PRECISION DEFAULT 1.0,
    bidirectional INTEGER DEFAULT 0,
    context TEXT DEFAULT '{}',
    metadata TEXT DEFAULT '{}',
    co_activations INTEGER DEFAULT 0,
    successful_co_activations INTEGER DEFAULT 0,
    last_strengthened DOUBLE PRECISION DEFAULT 0.0,
    last_decayed DOUBLE PRECISION DEFAULT 0.0,
    success_by_task_type TEXT DEFAULT '{}',
    UNIQUE(source_id, target_id, relation_type)
  )`,
  `CREATE TABLE IF NOT EXISTS hebbian_metadata (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
  // _migrate_tables_pg: columns added after the first release.
  `ALTER TABLE hebbian_nodes ADD COLUMN IF NOT EXISTS valid_until DOUBLE PRECISION DEFAULT 0.0`,
  `ALTER TABLE hebbian_edges ADD COLUMN IF NOT EXISTS success_by_task_type TEXT DEFAULT '{}'`,
];

export class GraphPersistence {
  constructor(private readonly pool: Pool) {}

  /** Create and migrate the Hebbian tables (idempotent), as the Python constructor did. */
  async ensureTables(): Promise<void> {
    for (const statement of HEBBIAN_TABLES) await this.pool.query(statement);
  }

  async getMetadata(key: string): Promise<string | null> {
    const { rows } = await this.pool.query<{ value: string }>('SELECT value FROM hebbian_metadata WHERE key = $1', [key]);
    return rows[0]?.value ?? null;
  }

  async setMetadata(key: string, value: string): Promise<void> {
    await this.pool.query(
      'INSERT INTO hebbian_metadata (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
      [key, value],
    );
  }

  /** Replace the stored graph with this one, in one transaction (as the original did). */
  async saveGraph(graph: KnowledgeGraph): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM hebbian_nodes');
      await client.query('DELETE FROM hebbian_edges');
      for (const node of graph.nodes.values()) {
        await client.query(
          `INSERT INTO hebbian_nodes
             (id, label, node_type, attributes, embedding, created_at, updated_at,
              metadata, content, summary, importance, access_count, last_accessed,
              pinned, valid_until)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
          [
            node.id,
            node.label,
            node.node_type,
            pyJsonDumps(node.attributes),
            node.embedding ? fromFloat32(node.embedding) : null,
            node.created_at,
            node.updated_at,
            pyJsonDumps(node.metadata),
            node.content,
            node.summary,
            node.importance,
            node.access_count,
            node.last_accessed,
            node.pinned ? 1 : 0,
            node.valid_until,
          ],
        );
      }
      for (const edge of graph.edges) {
        await client.query(
          `INSERT INTO hebbian_edges
             (source_id, target_id, relation_type, weight, confidence,
              bidirectional, context, metadata, co_activations,
              successful_co_activations, last_strengthened, last_decayed,
              success_by_task_type)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
           ON CONFLICT (source_id, target_id, relation_type) DO UPDATE SET
             weight = EXCLUDED.weight, confidence = EXCLUDED.confidence,
             bidirectional = EXCLUDED.bidirectional, context = EXCLUDED.context,
             metadata = EXCLUDED.metadata, co_activations = EXCLUDED.co_activations,
             successful_co_activations = EXCLUDED.successful_co_activations,
             last_strengthened = EXCLUDED.last_strengthened,
             last_decayed = EXCLUDED.last_decayed,
             success_by_task_type = EXCLUDED.success_by_task_type`,
          [
            edge.source_id,
            edge.target_id,
            edge.relation_type,
            edge.weight,
            edge.confidence,
            edge.bidirectional ? 1 : 0,
            pyJsonDumps(edge.context),
            pyJsonDumps(edge.metadata),
            edge.co_activations,
            edge.successful_co_activations,
            edge.last_strengthened,
            edge.last_decayed,
            pyJsonDumps(edge.success_by_task_type),
          ],
        );
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /** Load the stored graph. Throws on malformed rows, as the original did. */
  async loadGraph(): Promise<KnowledgeGraph> {
    const graph = new KnowledgeGraph();
    const nodes = await this.pool.query<NodeRow>('SELECT * FROM hebbian_nodes');
    for (const row of nodes.rows) {
      const node = graph.addNode(row.id, row.label, row.node_type, {
        attributes: JSON.parse(row.attributes) as Record<string, unknown>,
        content: row.content,
        summary: row.summary,
        importance: Number(row.importance),
        pinned: Boolean(row.pinned),
        valid_until: Number(row.valid_until),
      });
      node.created_at = Number(row.created_at);
      node.updated_at = Number(row.updated_at);
      node.metadata = JSON.parse(row.metadata) as Record<string, unknown>;
      node.access_count = Number(row.access_count);
      node.last_accessed = Number(row.last_accessed);
      if (row.embedding !== null && row.embedding !== undefined) node.embedding = toFloat32(row.embedding);
    }
    const edges = await this.pool.query<EdgeRow>('SELECT * FROM hebbian_edges');
    for (const row of edges.rows) {
      const edge = graph.addEdge(row.source_id, row.target_id, relationType(row.relation_type), {
        weight: Number(row.weight),
        confidence: Number(row.confidence),
        bidirectional: false,
        context: JSON.parse(row.context) as Record<string, unknown>,
      });
      edge.metadata = JSON.parse(row.metadata) as Record<string, unknown>;
      edge.co_activations = Number(row.co_activations);
      edge.successful_co_activations = Number(row.successful_co_activations);
      edge.last_strengthened = Number(row.last_strengthened);
      edge.last_decayed = Number(row.last_decayed);
      const sbt = row.success_by_task_type ?? '{}';
      edge.success_by_task_type = sbt ? (JSON.parse(sbt) as Record<string, number[]>) : {};
    }
    return graph;
  }

  async updateEdgeWeights(edges: GraphEdge[]): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      for (const edge of edges) {
        await client.query(
          `UPDATE hebbian_edges SET weight=$1, co_activations=$2,
             successful_co_activations=$3, last_strengthened=$4, last_decayed=$5,
             success_by_task_type=$6
           WHERE source_id=$7 AND target_id=$8 AND relation_type=$9`,
          [
            edge.weight,
            edge.co_activations,
            edge.successful_co_activations,
            edge.last_strengthened,
            edge.last_decayed,
            pyJsonDumps(edge.success_by_task_type),
            edge.source_id,
            edge.target_id,
            edge.relation_type,
          ],
        );
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}
