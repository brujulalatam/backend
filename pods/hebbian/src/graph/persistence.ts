import { readFileSync, writeFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

import pg from 'pg';

import {
  dictGet,
  type GraphEdge,
  type GraphNode,
  KnowledgeGraph,
  relationTypeFromValue,
} from '@/graph/knowledge-graph';
import { pyJsonLoads, pyTime, type Dict } from '@/py';

export const EXPORT_FORMAT_VERSION = 1;

/** The subset of `pg.Client` the persistence layer uses (injectable for tests). */
export interface PgClientLike {
  connect(): Promise<unknown>;
  query(text: string, values?: unknown[]): Promise<{ rows: Dict[] }>;
  end(): Promise<void>;
}

export type PgClientFactory = (connectionString: string) => PgClientLike;

const defaultPgClientFactory: PgClientFactory = (connectionString) =>
  new pg.Client({ connectionString }) as unknown as PgClientLike;

export function usePostgres(env: NodeJS.ProcessEnv = process.env): boolean {
  const url = env.DATABASE_URL ?? '';
  return url.startsWith('postgresql://') || url.startsWith('postgres://');
}

export interface GraphPersistenceOptions {
  env?: NodeJS.ProcessEnv;
  pgClientFactory?: PgClientFactory;
}

type Row = Record<string, unknown>;

const SQLITE_NODES = `
                CREATE TABLE IF NOT EXISTS nodes (
                    id TEXT PRIMARY KEY,
                    label TEXT NOT NULL,
                    node_type TEXT NOT NULL,
                    attributes TEXT DEFAULT '{}',
                    embedding BLOB,
                    created_at REAL DEFAULT 0.0,
                    updated_at REAL DEFAULT 0.0,
                    metadata TEXT DEFAULT '{}',
                    content TEXT DEFAULT '',
                    summary TEXT DEFAULT '',
                    importance REAL DEFAULT 0.5,
                    access_count INTEGER DEFAULT 0,
                    last_accessed REAL DEFAULT 0.0,
                    pinned INTEGER DEFAULT 0,
                    valid_until REAL DEFAULT 0.0
                )
            `;

const SQLITE_EDGES = `
                CREATE TABLE IF NOT EXISTS edges (
                    source_id TEXT NOT NULL,
                    target_id TEXT NOT NULL,
                    relation_type TEXT NOT NULL,
                    weight REAL DEFAULT 1.0,
                    confidence REAL DEFAULT 1.0,
                    bidirectional INTEGER DEFAULT 0,
                    context TEXT DEFAULT '{}',
                    metadata TEXT DEFAULT '{}',
                    co_activations INTEGER DEFAULT 0,
                    successful_co_activations INTEGER DEFAULT 0,
                    last_strengthened REAL DEFAULT 0.0,
                    last_decayed REAL DEFAULT 0.0,
                    success_by_task_type TEXT DEFAULT '{}'
                )
            `;

const SQLITE_EDGES_UNIQUE = `
                CREATE UNIQUE INDEX IF NOT EXISTS idx_edges_unique
                ON edges(source_id, target_id, relation_type)
            `;

const SQLITE_METADATA = `
                CREATE TABLE IF NOT EXISTS graph_metadata (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                )
            `;

const PG_NODES = `
                CREATE TABLE IF NOT EXISTS hebbian_nodes (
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
                )
            `;

const PG_EDGES = `
                CREATE TABLE IF NOT EXISTS hebbian_edges (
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
                )
            `;

const PG_METADATA = `
                CREATE TABLE IF NOT EXISTS hebbian_metadata (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                )
            `;

const NODE_COLUMNS = `(id, label, node_type, attributes, embedding, created_at, updated_at,
                        metadata, content, summary, importance, access_count, last_accessed,
                        pinned, valid_until)`;

const EDGE_COLUMNS = `(source_id, target_id, relation_type, weight, confidence,
                        bidirectional, context, metadata, co_activations,
                        successful_co_activations, last_strengthened, last_decayed,
                        success_by_task_type)`;

const PG_EDGE_UPSERT = `ON CONFLICT (source_id, target_id, relation_type) DO UPDATE SET
                        weight = EXCLUDED.weight, confidence = EXCLUDED.confidence,
                        bidirectional = EXCLUDED.bidirectional, context = EXCLUDED.context,
                        metadata = EXCLUDED.metadata, co_activations = EXCLUDED.co_activations,
                        successful_co_activations = EXCLUDED.successful_co_activations,
                        last_strengthened = EXCLUDED.last_strengthened,
                        last_decayed = EXCLUDED.last_decayed,
                        success_by_task_type = EXCLUDED.success_by_task_type`;

const EDGE_WEIGHT_UPDATE_SET = `weight=?, co_activations=?,
                       successful_co_activations=?, last_strengthened=?, last_decayed=?,
                       success_by_task_type=?
                       WHERE source_id=? AND target_id=? AND relation_type=?`;

function placeholders(count: number, style: 'sqlite' | 'pg'): string {
  return Array.from({ length: count }, (_, index) => (style === 'pg' ? `$${index + 1}` : '?')).join(', ');
}

/** `node.embedding.tobytes()` (float32), or null. */
function embeddingBlob(node: GraphNode): Buffer | null {
  if (node.embedding === null || node.embedding === undefined) return null;
  const floats = node.embedding instanceof Float32Array ? node.embedding : Float32Array.from(node.embedding);
  return Buffer.from(floats.buffer, floats.byteOffset, floats.byteLength);
}

/** `np.frombuffer(blob, dtype=np.float32)`. */
function embeddingFromBlob(blob: unknown): Float32Array {
  const bytes = blob instanceof Uint8Array ? blob : Buffer.from(blob as ArrayBuffer);
  if (bytes.byteLength % 4 !== 0) throw new Error('buffer size must be a multiple of element size');
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Float32Array(copy.buffer);
}

function nodeValues(node: GraphNode): unknown[] {
  return [
    node.id,
    node.label,
    node.nodeType,
    JSON.stringify(node.attributes),
    embeddingBlob(node),
    node.createdAt,
    node.updatedAt,
    JSON.stringify(node.metadata),
    node.content,
    node.summary,
    node.importance,
    node.accessCount,
    node.lastAccessed,
    node.pinned ? 1 : 0,
    node.validUntil,
  ];
}

function edgeValues(edge: GraphEdge): unknown[] {
  return [
    edge.sourceId,
    edge.targetId,
    edge.relationType,
    edge.weight,
    edge.confidence,
    edge.bidirectional ? 1 : 0,
    JSON.stringify(edge.context),
    JSON.stringify(edge.metadata),
    edge.coActivations,
    edge.successfulCoActivations,
    edge.lastStrengthened,
    edge.lastDecayed,
    JSON.stringify(edge.successByTaskType),
  ];
}

function edgeWeightValues(edge: GraphEdge): unknown[] {
  return [
    edge.weight,
    edge.coActivations,
    edge.successfulCoActivations,
    edge.lastStrengthened,
    edge.lastDecayed,
    JSON.stringify(edge.successByTaskType),
    edge.sourceId,
    edge.targetId,
    edge.relationType,
  ];
}

/** Converts a value for node:sqlite the way Python's sqlite3 adapts it (bool → int, None → NULL). */
function sqliteValue(value: unknown): SQLInputValue {
  if (value === undefined || value === null) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  return value as SQLInputValue;
}

function sqliteValues(values: unknown[]): SQLInputValue[] {
  return values.map(sqliteValue);
}

function graphFromRows(nodeRows: Row[], edgeRows: Row[]): KnowledgeGraph {
  const graph = new KnowledgeGraph();
  for (const row of nodeRows) {
    const node = graph.addNode(row.id as string, row.label as string, row.node_type as string, {
      attributes: pyJsonLoads(row.attributes) as Dict,
      content: row.content as string,
      summary: row.summary as string,
      importance: row.importance as number,
      pinned: Boolean(row.pinned),
      validUntil: row.valid_until as number,
    });
    node.createdAt = row.created_at as number;
    node.updatedAt = row.updated_at as number;
    node.metadata = pyJsonLoads(row.metadata) as Dict;
    node.accessCount = row.access_count as number;
    node.lastAccessed = row.last_accessed as number;
    if (row.embedding !== null && row.embedding !== undefined) node.embedding = embeddingFromBlob(row.embedding);
  }

  for (const row of edgeRows) {
    const edge = graph.addEdge(row.source_id as string, row.target_id as string, relationTypeFromValue(row.relation_type), {
      weight: row.weight as number,
      confidence: row.confidence as number,
      bidirectional: false,
      context: pyJsonLoads(row.context) as Dict,
    });
    edge.metadata = pyJsonLoads(row.metadata) as Dict;
    edge.coActivations = row.co_activations as number;
    edge.successfulCoActivations = row.successful_co_activations as number;
    edge.lastStrengthened = row.last_strengthened as number;
    edge.lastDecayed = row.last_decayed as number;
    const sbt = Object.hasOwn(row, 'success_by_task_type') ? row.success_by_task_type : '{}';
    edge.successByTaskType = sbt ? (pyJsonLoads(sbt) as Record<string, number[]>) : {};
  }
  return graph;
}

/**
 * Stores the knowledge graph in SQLite (`nodes`, `edges`, `graph_metadata`) or, when DATABASE_URL is a
 * Postgres URL, in Postgres (`hebbian_nodes`, `hebbian_edges`, `hebbian_metadata`). Every operation opens
 * its own connection and runs in one transaction, like the Python implementation.
 */
export class GraphPersistence {
  readonly pg: boolean;
  private readonly env: NodeJS.ProcessEnv;
  private readonly pgClientFactory: PgClientFactory;

  private constructor(
    readonly dbPath: string,
    options: GraphPersistenceOptions,
  ) {
    this.env = options.env ?? process.env;
    this.pg = usePostgres(this.env);
    this.pgClientFactory = options.pgClientFactory ?? defaultPgClientFactory;
  }

  static async open(dbPath = 'hebbian_graph.db', options: GraphPersistenceOptions = {}): Promise<GraphPersistence> {
    const persistence = new GraphPersistence(dbPath, options);
    await persistence.initTables();
    await persistence.migrateTables();
    return persistence;
  }

  private withSqlite<T>(fn: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(this.dbPath);
    try {
      return fn(db);
    } finally {
      db.close();
    }
  }

  /** Runs `fn` inside BEGIN/COMMIT; rolls back and rethrows on error (sqlite3's implicit transaction). */
  private sqliteTransaction(fn: (db: DatabaseSync) => void): void {
    this.withSqlite((db) => {
      db.exec('BEGIN');
      try {
        fn(db);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    });
  }

  private async withPg<T>(fn: (client: PgClientLike) => Promise<T>, transaction: boolean): Promise<T> {
    const client = this.pgClientFactory(this.env.DATABASE_URL ?? '');
    await client.connect();
    try {
      if (!transaction) return await fn(client);
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } finally {
      // Closing without COMMIT discards the transaction, as psycopg2's conn.close() does.
      await client.end();
    }
  }

  private async initTables(): Promise<void> {
    if (this.pg) {
      await this.withPg(async (client) => {
        await client.query(PG_NODES);
        await client.query(PG_EDGES);
        await client.query(PG_METADATA);
      }, true);
      return;
    }
    this.withSqlite((db) => {
      db.exec(SQLITE_NODES);
      db.exec(SQLITE_EDGES);
      db.exec(SQLITE_EDGES_UNIQUE);
      db.exec(SQLITE_METADATA);
    });
  }

  private async migrateTables(): Promise<void> {
    if (this.pg) {
      await this.withPg(async (client) => {
        const nodeColumns = new Set(
          (
            await client.query(`
                SELECT column_name FROM information_schema.columns
                WHERE table_name = 'hebbian_nodes'
            `)
          ).rows.map((row) => row.column_name),
        );
        if (nodeColumns.size > 0 && !nodeColumns.has('valid_until')) {
          await client.query('ALTER TABLE hebbian_nodes ADD COLUMN valid_until DOUBLE PRECISION DEFAULT 0.0');
        }
        const edgeColumns = new Set(
          (
            await client.query(`
                SELECT column_name FROM information_schema.columns
                WHERE table_name = 'hebbian_edges'
            `)
          ).rows.map((row) => row.column_name),
        );
        if (edgeColumns.size > 0 && !edgeColumns.has('success_by_task_type')) {
          await client.query("ALTER TABLE hebbian_edges ADD COLUMN success_by_task_type TEXT DEFAULT '{}'");
        }
      }, true);
      return;
    }
    this.withSqlite((db) => {
      const columns = new Set(db.prepare('PRAGMA table_info(nodes)').all().map((row) => row.name));
      if (!columns.has('valid_until')) db.exec('ALTER TABLE nodes ADD COLUMN valid_until REAL DEFAULT 0.0');
      db.exec(SQLITE_EDGES_UNIQUE);
      const edgeColumns = new Set(db.prepare('PRAGMA table_info(edges)').all().map((row) => row.name));
      if (!edgeColumns.has('success_by_task_type')) {
        db.exec("ALTER TABLE edges ADD COLUMN success_by_task_type TEXT DEFAULT '{}'");
      }
    });
  }

  async getMetadata(key: string): Promise<string | null> {
    if (this.pg) {
      return this.withPg(async (client) => {
        const { rows } = await client.query('SELECT value FROM hebbian_metadata WHERE key = $1', [key]);
        return rows.length > 0 ? (rows[0].value as string) : null;
      }, false);
    }
    return this.withSqlite((db) => {
      const row = db.prepare('SELECT value FROM graph_metadata WHERE key = ?').get(key);
      return row ? (row.value as string) : null;
    });
  }

  async setMetadata(key: string, value: string): Promise<void> {
    if (this.pg) {
      await this.withPg(async (client) => {
        await client.query(
          'INSERT INTO hebbian_metadata (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
          [key, value],
        );
      }, true);
      return;
    }
    this.sqliteTransaction((db) => {
      db.prepare('INSERT OR REPLACE INTO graph_metadata (key, value) VALUES (?, ?)').run(key, value);
    });
  }

  async saveGraph(graph: KnowledgeGraph): Promise<void> {
    if (this.pg) {
      await this.withPg(async (client) => {
        await client.query('DELETE FROM hebbian_nodes');
        await client.query('DELETE FROM hebbian_edges');
        const insertNode = `INSERT INTO hebbian_nodes
                       ${NODE_COLUMNS}
                       VALUES (${placeholders(15, 'pg')})`;
        for (const node of graph.nodes.values()) await client.query(insertNode, nodeValues(node));
        const insertEdge = `INSERT INTO hebbian_edges
                       ${EDGE_COLUMNS}
                       VALUES (${placeholders(13, 'pg')})
                       ${PG_EDGE_UPSERT}`;
        for (const edge of graph.edges) await client.query(insertEdge, edgeValues(edge));
      }, true);
      return;
    }
    this.sqliteTransaction((db) => {
      db.exec('DELETE FROM nodes');
      db.exec('DELETE FROM edges');
      const insertNode = db.prepare(`INSERT INTO nodes
                       ${NODE_COLUMNS}
                       VALUES (${placeholders(15, 'sqlite')})`);
      for (const node of graph.nodes.values()) insertNode.run(...sqliteValues(nodeValues(node)));
      const insertEdge = db.prepare(`INSERT OR REPLACE INTO edges
                       ${EDGE_COLUMNS}
                       VALUES (${placeholders(13, 'sqlite')})`);
      for (const edge of graph.edges) insertEdge.run(...sqliteValues(edgeValues(edge)));
    });
  }

  async loadGraph(): Promise<KnowledgeGraph> {
    if (this.pg) {
      return this.withPg(async (client) => {
        const nodes = (await client.query('SELECT * FROM hebbian_nodes')).rows;
        const edges = (await client.query('SELECT * FROM hebbian_edges')).rows;
        return graphFromRows(nodes, edges);
      }, false);
    }
    return this.withSqlite((db) => {
      const nodes = db.prepare('SELECT * FROM nodes').all() as Row[];
      const edges = db.prepare('SELECT * FROM edges').all() as Row[];
      return graphFromRows(nodes, edges);
    });
  }

  async updateEdgeWeights(edges: GraphEdge[]): Promise<void> {
    if (this.pg) {
      await this.withPg(async (client) => {
        let index = 0;
        const set = EDGE_WEIGHT_UPDATE_SET.replace(/\?/g, () => `$${++index}`);
        for (const edge of edges) await client.query(`UPDATE hebbian_edges SET ${set}`, edgeWeightValues(edge));
      }, true);
      return;
    }
    this.sqliteTransaction((db) => {
      const update = db.prepare(`UPDATE edges SET ${EDGE_WEIGHT_UPDATE_SET}`);
      for (const edge of edges) update.run(...sqliteValues(edgeWeightValues(edge)));
    });
  }

  /** Exports the graph as versioned JSON with provenance metadata. */
  exportGraph(
    graph: KnowledgeGraph,
    filepath: string,
    options: { domain?: string; description?: string; author?: string; excludeEpisodes?: boolean } = {},
  ): void {
    const { domain = '', description = '', author = '', excludeEpisodes = true } = options;
    const nodesData: Dict[] = [];
    for (const node of graph.nodes.values()) {
      if (excludeEpisodes && node.nodeType === 'episode') continue;
      const data = node.toDict();
      data.created_at = node.createdAt;
      data.updated_at = node.updatedAt;
      nodesData.push(data);
    }

    const exportedIds = new Set(nodesData.map((node) => node.id));
    const edgesData = graph.edges
      .filter((edge) => exportedIds.has(edge.sourceId) && exportedIds.has(edge.targetId))
      .map((edge) => edge.toDict());

    const exported = {
      format_version: EXPORT_FORMAT_VERSION,
      exported_at: pyTime(),
      provenance: { domain, description, author },
      graph: { nodes: nodesData, edges: edgesData },
    };
    writeFileSync(filepath, JSON.stringify(exported, null, 2));
  }

  /** Imports a graph from a versioned JSON export. */
  static importGraph(filepath: string): [KnowledgeGraph, Dict] {
    const data = JSON.parse(readFileSync(filepath, 'utf8')) as Dict;
    const version = dictGet(data, 'format_version', 0);
    if (version !== EXPORT_FORMAT_VERSION) {
      throw new Error(`Unsupported export format version: ${String(version)} (expected ${EXPORT_FORMAT_VERSION})`);
    }

    const graph = new KnowledgeGraph();
    const graphData = data.graph as { nodes: Dict[]; edges: Dict[] };
    for (const nodeDict of graphData.nodes) {
      const node = graph.addNode(nodeDict.id as string, nodeDict.label as string, nodeDict.node_type as string, {
        attributes: dictGet(nodeDict, 'attributes', {}) as Dict,
        content: dictGet(nodeDict, 'content', '') as string,
        summary: dictGet(nodeDict, 'summary', '') as string,
        importance: dictGet(nodeDict, 'importance', 0.5) as number,
        pinned: dictGet(nodeDict, 'pinned', false) as boolean,
        validUntil: dictGet(nodeDict, 'valid_until', 0.0) as number,
      });
      node.createdAt = dictGet(nodeDict, 'created_at', 0.0) as number;
      node.updatedAt = dictGet(nodeDict, 'updated_at', 0.0) as number;
      node.metadata = dictGet(nodeDict, 'metadata', {}) as Dict;
      node.accessCount = dictGet(nodeDict, 'access_count', 0) as number;
      node.lastAccessed = dictGet(nodeDict, 'last_accessed', 0.0) as number;
    }

    for (const edgeDict of graphData.edges) {
      try {
        if (!Object.hasOwn(edgeDict, 'source_id') || !Object.hasOwn(edgeDict, 'target_id')) continue;
        const edge = graph.addEdge(
          edgeDict.source_id as string,
          edgeDict.target_id as string,
          relationTypeFromValue(edgeDict.relation_type),
          {
            weight: dictGet(edgeDict, 'weight', 1.0) as number,
            confidence: dictGet(edgeDict, 'confidence', 1.0) as number,
            bidirectional: false,
            context: dictGet(edgeDict, 'context', {}) as Dict,
          },
        );
        edge.coActivations = dictGet(edgeDict, 'co_activations', 0) as number;
        edge.successfulCoActivations = dictGet(edgeDict, 'successful_co_activations', 0) as number;
        edge.lastStrengthened = dictGet(edgeDict, 'last_strengthened', 0.0) as number;
        edge.lastDecayed = dictGet(edgeDict, 'last_decayed', 0.0) as number;
        edge.successByTaskType = dictGet(edgeDict, 'success_by_task_type', {}) as Record<string, number[]>;
      } catch {
        // ValueError / KeyError: skip the edge.
        continue;
      }
    }

    const metadata: Dict = {
      provenance: dictGet(data, 'provenance', {}),
      quality_metrics: dictGet(data, 'quality_metrics', {}),
      exported_at: dictGet(data, 'exported_at', 0),
    };
    return [graph, metadata];
  }
}
