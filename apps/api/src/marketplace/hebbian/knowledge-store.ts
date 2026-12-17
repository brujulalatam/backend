import { Inject, Injectable, Logger } from '@nestjs/common';
import { PG_POOL } from '@brujula/database';
import type { Pool } from 'pg';
import { pyHead } from '@/marketplace/common/py';
import { KnowledgeExtractor } from '@/marketplace/hebbian/extractor';
import { HebbianEdgeEngine } from '@/marketplace/hebbian/hebbian-engine';
import { IntrospectionEngine } from '@/marketplace/hebbian/introspection';
import { KnowledgeGraph } from '@/marketplace/hebbian/knowledge-graph';
import { KnowledgeLoader } from '@/marketplace/hebbian/loader';
import { GraphPersistence } from '@/marketplace/hebbian/persistence';
import { buildPersonalityPrompt, PersonalitySynthesizer } from '@/marketplace/hebbian/personality';
import { RetrievalGate } from '@/marketplace/hebbian/retrieval-gate';
import { WorkingMemoryBuffer } from '@/marketplace/hebbian/working-memory';
import { activeProvider, chatCompletion, type Fetch, type ProviderConfig } from '@/marketplace/llm/provider';

/**
 * The research agent's knowledge store and the bridge the API uses
 * (`research_agent.knowledge` + `research_agent.hebbian_bridge`).
 *
 * EXPERIMENTAL. The learning benefit is not demonstrated: the original
 * repository's own cross-session recall benchmark measured 20% recall with
 * memory and 20% without, with no edges carried between sessions. Treat it
 * as a mechanism under evaluation, not as a claim about results.
 */
export const CONFIDENCE_THRESHOLD = 0.7;

export interface SearchResult {
  id: string;
  content: string;
  source: string;
  confidence: number;
  label: string;
}

/** 16-bit content hash for finding ids (Python's `hash()` is randomised per process anyway). */
function hash16(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h & 0xffff;
}

export class ResearchKnowledgeStore {
  readonly engine: HebbianEdgeEngine;
  readonly buffer: WorkingMemoryBuffer;
  readonly gate: RetrievalGate;
  readonly loader = new KnowledgeLoader();
  readonly extractor: KnowledgeExtractor;

  constructor(
    readonly graph: KnowledgeGraph,
    private readonly persistence: GraphPersistence,
    private readonly provider: ProviderConfig | null,
    private readonly http?: Fetch,
  ) {
    this.engine = new HebbianEdgeEngine(graph);
    this.buffer = new WorkingMemoryBuffer(graph, 2000);
    this.gate = new RetrievalGate(graph, this.buffer, this.engine, { maxPullTokens: 1500 });
    this.extractor = new KnowledgeExtractor(graph, this.loader, (prompt) => this.llmCall(prompt));
  }

  /** LLM callable for the extractor: "[]" when unconfigured or on any error. */
  async llmCall(prompt: string): Promise<string> {
    if (!this.provider?.baseUrl || !this.provider.apiKey) return '[]';
    try {
      const content = await chatCompletion(
        this.provider,
        {
          model: this.provider.model || 'llama-3.1-8b-instruct',
          messages: [{ role: 'user', content: prompt }],
          temperature: 0,
          max_tokens: 512,
        },
        { fetch: this.http },
      );
      return content || '[]';
    } catch {
      return '[]';
    }
  }

  /** TF-IDF + Hebbian boost retrieval. */
  search(query: string, topK = 5): SearchResult[] {
    const results: SearchResult[] = [];
    for (const id of this.gate.seedFromContext(query, topK)) {
      const node = this.graph.getNode(id);
      if (!node) continue;
      results.push({
        id: node.id,
        content: node.content || node.summary || node.label,
        source: (node.metadata.source_url as string | undefined) ?? 'knowledge_graph',
        confidence: node.importance,
        label: node.label,
      });
    }
    return results;
  }

  /** Extract new facts, strengthen co-activated edges, persist. */
  async ingest(question: string, answer: string, pulledIds: string[] = []): Promise<string[]> {
    const newIds = await this.extractor.extract(question, answer, pulledIds);
    const active = [...pulledIds, ...newIds];
    if (active.length >= 2) this.engine.strengthen(active, true);
    await this.persistence.saveGraph(this.graph);
    return newIds;
  }

  /** Store a finding as a knowledge node. */
  async storeFinding(content: string, sourceUrl = '', importance = 0.5, domain = 'Research'): Promise<string> {
    const nodeId = `finding_${Math.trunc(Date.now() / 1000)}_${hash16(content).toString(16).padStart(4, '0')}`;
    this.loader.addNode(this.graph, nodeId, pyHead(content, 80), content, domain, { nodeType: 'finding', importance });
    const node = this.graph.getNode(nodeId);
    if (node) node.metadata.source_url = sourceUrl;
    await this.persistence.saveGraph(this.graph);
    return nodeId;
  }

  /** Decay unused edges and prune dead ones. */
  async decayAndPrune(): Promise<{ edges_decayed: number; edges_pruned: number }> {
    const decay = this.engine.decayAll();
    const pruned = this.engine.prune();
    await this.persistence.saveGraph(this.graph);
    return { edges_decayed: decay.edges_decayed, edges_pruned: pruned };
  }
}

/** `query_hebbian`: a recommended handle and its confidence, or `[null, 0]`. */
export function queryHebbian(knowledge: ResearchKnowledgeStore | null, capabilities: string[]): [string | null, number] {
  if (!knowledge) return [null, 0];
  let results: SearchResult[];
  try {
    results = knowledge.search(capabilities.join(' '), 10);
  } catch {
    return [null, 0];
  }
  if (!results.length) return [null, 0];
  const maxBy = (items: SearchResult[]) =>
    items.reduce((best, r) => ((r.confidence ?? 0) > (best.confidence ?? 0) ? r : best), items[0] as SearchResult);
  const agentResults = results.filter((r) => typeof r.source === 'string' && r.source.startsWith('agent:'));
  if (agentResults.length) {
    const best = maxBy(agentResults);
    if ((best.confidence ?? 0) >= CONFIDENCE_THRESHOLD) return [best.source.replaceAll('agent:', ''), best.confidence];
  }
  const best = maxBy(results);
  if ((best.confidence ?? 0) >= CONFIDENCE_THRESHOLD) return [best.label || best.id, best.confidence];
  return [null, 0];
}

/** `reinforce_hebbian`: strengthen the capability-to-handle association. Never throws. */
export async function reinforceHebbian(
  knowledge: ResearchKnowledgeStore | null,
  capability: string,
  handle: string,
): Promise<void> {
  if (!knowledge) return;
  try {
    await knowledge.ingest(capability, handle);
  } catch {
    // best effort, as in the original
  }
}

/** `store_output`: ingest a compliant output and store a findable association node. */
export async function storeOutput(
  knowledge: ResearchKnowledgeStore | null,
  task: string,
  handle: string,
  output: string,
  capabilities: string[],
): Promise<string | null> {
  if (!knowledge || !output) return null;
  try {
    const capKey = capabilities.join(' ');
    await knowledge.ingest(`${capKey}: ${task}`, output);
    return await knowledge.storeFinding(`${handle} agent completed ${capKey} task: ${pyHead(task, 100)}`, `agent:${handle}`, 0.85, capKey);
  } catch {
    return null;
  }
}

/** `get_personality_prompt`: "" when unavailable or the graph is too small. */
export function getPersonalityPrompt(knowledge: ResearchKnowledgeStore | null): string {
  if (!knowledge) return '';
  try {
    if (knowledge.graph.nodes.size < 5) return '';
    const model = new IntrospectionEngine(knowledge.graph).computeSelfModel();
    return buildPersonalityPrompt(new PersonalitySynthesizer().synthesize(model));
  } catch {
    return '';
  }
}

/**
 * `_load_knowledge()`: a fresh store per call, loaded from Postgres on the
 * configured provider. Null when the database is unreachable; an empty
 * graph when the stored one cannot be parsed (both as in the original).
 */
@Injectable()
export class KnowledgeService {
  private readonly logger = new Logger('hebbian');

  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  async load(): Promise<ResearchKnowledgeStore | null> {
    try {
      const persistence = new GraphPersistence(this.pool);
      await persistence.ensureTables();
      let graph: KnowledgeGraph;
      try {
        graph = await persistence.loadGraph();
      } catch (error) {
        this.logger.warn(`Hebbian graph could not be loaded, starting empty: ${String(error)}`);
        graph = new KnowledgeGraph();
      }
      return new ResearchKnowledgeStore(graph, persistence, activeProvider());
    } catch {
      return null;
    }
  }
}
