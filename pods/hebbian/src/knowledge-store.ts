import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import OpenAI from 'openai';

import { KnowledgeExtractor } from '@/graph/extractor';
import { HebbianEdgeEngine } from '@/graph/hebbian-engine';
import { KnowledgeGraph } from '@/graph/knowledge-graph';
import { KnowledgeLoader } from '@/graph/loader';
import { GraphPersistence, type PgClientFactory } from '@/graph/persistence';
import { RetrievalGate } from '@/graph/retrieval-gate';
import { WorkingMemoryBuffer } from '@/graph/working-memory';
import { assertHashable, pyStrSlice, pyTime, pyTruthy, pyTypeName, type Dict } from '@/py';

export const DEFAULT_DB = join(homedir(), '.research_agent', 'knowledge.db');

/** The part of the OpenAI client the extractor's LLM call uses. */
export interface ChatClient {
  chat: {
    completions: {
      create(body: {
        model: string;
        messages: Array<{ role: 'user'; content: string }>;
        temperature: number;
        max_tokens: number;
      }): Promise<{ choices: Array<{ message: { content: string | null } }> }>;
    };
  };
}

export interface KnowledgeStoreOptions {
  dbPath?: string;
  llmBaseUrl?: string | null;
  llmApiKey?: string | null;
  llmModel?: string | null;
  importPath?: string | null;
  /** Replaces the OpenAI client (tests). Only used when both llmBaseUrl and llmApiKey are set. */
  chatClient?: ChatClient;
  env?: NodeJS.ProcessEnv;
  pgClientFactory?: PgClientFactory;
}

export interface SearchResult {
  id: string;
  content: unknown;
  source: unknown;
  confidence: number;
  label: string;
}

/**
 * Stands in for Python's per-process randomized `hash(str)`: stable within a process, different across
 * processes. Only the low 16 bits are used, like `hash(content) & 0xFFFF`.
 */
const HASH_SALT = randomBytes(16);

function contentHash16(content: string): number {
  return createHash('sha256').update(HASH_SALT).update(content).digest().readUInt16BE(0);
}

/** Adapter over the Hebbian modules: TF-IDF + Hebbian retrieval, LLM fact extraction, persistence. */
export class ResearchKnowledgeStore {
  graph!: KnowledgeGraph;
  importMetadata: Dict = {};
  private persistence!: GraphPersistence;
  private engine!: HebbianEdgeEngine;
  private buffer!: WorkingMemoryBuffer;
  private gate!: RetrievalGate;
  private loader!: KnowledgeLoader;
  private extractor!: KnowledgeExtractor;
  private llmClient: ChatClient | null = null;
  private llmModel: string | null = null;

  private constructor(readonly dbPath: string) {}

  static async create(options: KnowledgeStoreOptions = {}): Promise<ResearchKnowledgeStore> {
    const dbPath = options.dbPath ?? DEFAULT_DB;
    mkdirSync(dirname(dbPath), { recursive: true });

    const store = new ResearchKnowledgeStore(dbPath);
    store.persistence = await GraphPersistence.open(dbPath, { env: options.env, pgClientFactory: options.pgClientFactory });

    if (options.importPath) {
      [store.graph, store.importMetadata] = GraphPersistence.importGraph(options.importPath);
    } else {
      store.importMetadata = {};
      try {
        store.graph = await store.persistence.loadGraph();
      } catch {
        store.graph = new KnowledgeGraph();
      }
    }

    store.engine = new HebbianEdgeEngine(store.graph);
    store.buffer = new WorkingMemoryBuffer(store.graph, 2000);
    store.gate = new RetrievalGate(store.graph, store.buffer, store.engine, { maxPullTokens: 1500 });
    store.loader = new KnowledgeLoader();

    store.llmModel = options.llmModel ?? null;
    if (options.llmBaseUrl && options.llmApiKey) {
      store.llmClient =
        options.chatClient ?? (new OpenAI({ baseURL: options.llmBaseUrl, apiKey: options.llmApiKey }) as unknown as ChatClient);
    }

    store.extractor = new KnowledgeExtractor(store.graph, store.loader, (prompt) => store.llmCall(prompt));
    return store;
  }

  /** LLM callable for the extractor: any failure yields "[]". */
  private async llmCall(prompt: string): Promise<string> {
    if (!this.llmClient) return '[]';
    try {
      const response = await this.llmClient.chat.completions.create({
        model: this.llmModel || 'llama-3.1-8b-instruct',
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.0,
        max_tokens: 512,
      });
      return response.choices[0].message.content || '[]';
    } catch {
      return '[]';
    }
  }

  /** TF-IDF + Hebbian boost retrieval. */
  search(query: unknown, topK: unknown = 5): SearchResult[] {
    const pulledIds = this.gate.seedFromContext(query, topK);
    const results: SearchResult[] = [];
    for (const id of pulledIds) {
      const node = this.graph.getNode(id);
      if (!node) continue;
      results.push({
        id: node.id,
        content: pyTruthy(node.content) ? node.content : pyTruthy(node.summary) ? node.summary : node.label,
        source: Object.hasOwn(node.metadata, 'source_url') ? node.metadata.source_url : 'knowledge_graph',
        confidence: node.importance,
        label: node.label,
      });
    }
    return results;
  }

  /** Extracts new facts, strengthens co-activated edges and persists. */
  async ingest(question: unknown, answer: unknown, pulledIds: unknown = null): Promise<string[]> {
    const pulled = pyTruthy(pulledIds) ? pulledIds : [];

    const newIds = await this.extractor.extract(question, answer, pulled);

    if (!Array.isArray(pulled)) {
      if (typeof pulled === 'string') throw new TypeError('can only concatenate str (not "list") to str');
      throw new TypeError(`unsupported operand type(s) for +: '${pyTypeName(pulled)}' and 'list'`);
    }
    const allActive = [...(pulled as string[]), ...newIds];
    if (allActive.length >= 2) this.engine.strengthen(allActive, true);

    await this.persistence.saveGraph(this.graph);
    return newIds;
  }

  /** Explicitly stores a finding as a knowledge node. */
  async storeFinding(
    content: unknown,
    options: { sourceUrl?: string; importance?: number; domain?: string } = {},
  ): Promise<string> {
    const { sourceUrl = '', importance = 0.5, domain = 'Research' } = options;
    assertHashable(content);
    if (typeof content !== 'string') throw new TypeError(`'${pyTypeName(content)}' object is not subscriptable`);

    const nodeId = `finding_${Math.floor(pyTime())}_${contentHash16(content).toString(16).padStart(4, '0')}`;
    KnowledgeLoader.addNode(this.graph, nodeId, pyStrSlice(content, 80), content, domain, {
      nodeType: 'finding',
      importance,
    });
    const node = this.graph.getNode(nodeId);
    if (node) node.metadata.source_url = sourceUrl;

    await this.persistence.saveGraph(this.graph);
    return nodeId;
  }

  /** Decays unused edges and prunes dead ones. */
  async decayAndPrune(): Promise<{ edges_decayed: number; edges_pruned: number }> {
    const decayStats = this.engine.decayAll();
    const prunedCount = this.engine.prune();
    await this.persistence.saveGraph(this.graph);
    return {
      edges_decayed: decayStats.edges_decayed ?? 0,
      edges_pruned: prunedCount,
    };
  }
}
