import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

import { type HebbianConfig } from '@/config';
import { type PgClientFactory } from '@/graph/persistence';
import { type ChatClient, ResearchKnowledgeStore } from '@/knowledge-store';
import { pyGet, pyRound, pyStr, pyStrip, pyStrSlice, pyTruthy, pyTypeName, type Dict } from '@/py';

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: unknown;
  result?: unknown;
  error?: { code: number; message: string };
}

export interface BuildStoreOptions {
  env?: NodeJS.ProcessEnv;
  chatClient?: ChatClient;
  pgClientFactory?: PgClientFactory;
  log?: (line: string) => void;
}

const stderrLog = (line: string): void => {
  process.stderr.write(`${line}\n`);
};

export async function buildStore(config: HebbianConfig, options: BuildStoreOptions = {}): Promise<ResearchKnowledgeStore> {
  const log = options.log ?? stderrLog;
  mkdirSync(dirname(config.dbPath), { recursive: true });
  const backend = config.databaseUrl.startsWith('postgresql://') || config.databaseUrl.startsWith('postgres://') ? 'postgresql' : 'sqlite';
  log(`[HEBBIAN] backend=${backend} db_path=${config.dbPath}`);
  const store = await ResearchKnowledgeStore.create({
    dbPath: config.dbPath,
    llmBaseUrl: config.llmApiKey ? config.llmBaseUrl : null,
    llmApiKey: config.llmApiKey || null,
    llmModel: config.llmModel,
    chatClient: options.chatClient,
    env: options.env,
    pgClientFactory: options.pgClientFactory,
  });
  log(`[HEBBIAN] loaded ${store.graph.nodes.size} nodes, ${store.graph.edges.length} edges`);
  return store;
}

export function handleSearch(store: ResearchKnowledgeStore, params: unknown): Dict {
  const query = pyGet(params, 'query', pyGet(params, 'message', ''));
  const topK = pyGet(params, 'top_k', 5);
  if (!pyTruthy(query)) return { error: 'query is required' };
  const results = store.search(query, topK);
  return { results, count: results.length };
}

export async function handleIngest(
  store: ResearchKnowledgeStore,
  params: unknown,
  log: (line: string) => void = stderrLog,
): Promise<Dict> {
  const question = pyGet(params, 'question', pyGet(params, 'message', ''));
  const answer = pyGet(params, 'answer', '');
  const pulledIds = pyGet(params, 'pulled_ids', []);
  if (!pyTruthy(question) || !pyTruthy(answer)) return { error: 'question and answer are required' };
  const newIds = await store.ingest(question, answer, pulledIds);
  log(
    `[HEBBIAN] ingested ${newIds.length} nodes, total=${store.graph.nodes.size} nodes, ${store.graph.edges.length} edges`,
  );
  return { new_ids: newIds, total_nodes: store.graph.nodes.size };
}

export async function handleStoreFinding(store: ResearchKnowledgeStore, params: unknown): Promise<Dict> {
  const content = pyGet(params, 'content', pyGet(params, 'message', ''));
  const importance = pyGet(params, 'importance', 0.5);
  if (!pyTruthy(content)) return { error: 'content is required' };
  const nodeId = await store.storeFinding(content, { importance: importance as number });
  return { node_id: nodeId };
}

/** `(node.content or node.summary or "")[:200]`. */
function preview(value: unknown): unknown {
  if (typeof value === 'string') return pyStrSlice(value, 200);
  if (Array.isArray(value)) return value.slice(0, 200);
  throw new TypeError(`'${pyTypeName(value)}' object is not subscriptable`);
}

/** Full graph structure for visualization. */
export function handleGraph(store: ResearchKnowledgeStore): Dict {
  const nodes: Dict[] = [];
  for (const [id, node] of store.graph.nodes) {
    nodes.push({
      id,
      label: node.label,
      content: preview(pyTruthy(node.content) ? node.content : pyTruthy(node.summary) ? node.summary : ''),
      type: node.nodeType,
      importance: node.importance,
      access_count: node.accessCount,
    });
  }

  const edges: Dict[] = [];
  for (const edgeList of store.graph.outgoingEdges.values()) {
    for (const edge of edgeList) {
      edges.push({
        source: edge.sourceId,
        target: edge.targetId,
        weight: pyRound(edge.weight, 3),
        relation: edge.relationType,
        co_activations: edge.coActivations,
      });
    }
  }

  return { nodes, edges, total_nodes: nodes.length, total_edges: edges.length };
}

export async function handleDecayAndPrune(store: ResearchKnowledgeStore): Promise<Dict> {
  return store.decayAndPrune();
}

/**
 * Handles one stdin line. Returns the response to write, or null for lines the Python pod ignored (blank
 * or not JSON). Throws for a request that is valid JSON but not an object, which crashed the Python pod.
 */
export async function processLine(
  store: ResearchKnowledgeStore,
  rawLine: string,
  log: (line: string) => void = stderrLog,
): Promise<JsonRpcResponse | null> {
  const line = pyStrip(rawLine);
  if (!line) return null;

  let request: unknown;
  try {
    request = JSON.parse(line);
  } catch {
    return null;
  }

  const id = pyGet(request, 'id', 0);
  const method = pyGet(request, 'method', '');
  let params = pyGet(request, 'params', {});
  if (typeof params === 'string') {
    try {
      params = JSON.parse(params);
    } catch {
      params = { message: params };
    }
  }

  const response: JsonRpcResponse = { jsonrpc: '2.0', id };
  try {
    if (method === 'ping') {
      response.result = { status: 'ok', agent: 'hebbian', nodes: store.graph.nodes.size };
    } else if (method === 'search') {
      response.result = handleSearch(store, params);
    } else if (method === 'ingest') {
      response.result = await handleIngest(store, params, log);
    } else if (method === 'store_finding') {
      response.result = await handleStoreFinding(store, params);
    } else if (method === 'decay_and_prune') {
      response.result = await handleDecayAndPrune(store);
    } else if (method === 'graph') {
      response.result = handleGraph(store);
    } else {
      response.error = { code: -32601, message: `method not found: ${pyStr(method)}` };
    }
  } catch (error) {
    response.error = { code: -32000, message: error instanceof Error ? error.message : String(error) };
  }
  return response;
}
