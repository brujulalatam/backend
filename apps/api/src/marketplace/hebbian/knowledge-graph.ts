/**
 * Hebbian memory: the knowledge graph. Port of `research_agent.hebbian.knowledge_graph`.
 *
 * EXPERIMENTAL. The learning benefit is not demonstrated: the original
 * repository's own cross-session recall benchmark measured 20% recall with
 * memory and 20% without. The mechanism is implemented and runs; that it
 * improves agent selection is not established.
 */
export enum RelationType {
  IS_A = 'is_a',
  PART_OF = 'part_of',
  HAS_A = 'has_a',
  RELATED_TO = 'related_to',
  SIMILAR_TO = 'similar_to',
  OPPOSITE_OF = 'opposite_of',
  CREATED_BY = 'created_by',
  USED_BY = 'used_by',
  DEPENDS_ON = 'depends_on',
  BEFORE = 'before',
  AFTER = 'after',
  DURING = 'during',
  LOCATED_IN = 'located_in',
  ADJACENT_TO = 'adjacent_to',
  CONTAINS = 'contains',
  ROUTES_TO = 'routes_to',
  QUERIES = 'queries',
  STORES = 'stores',
  REQUIRES = 'requires',
  ENABLES = 'enables',
  CONTRADICTS = 'contradicts',
  PRECEDES = 'precedes',
  ANALOGOUS_TO = 'analogous_to',
  CAUSES = 'causes',
  REFINES = 'refines',
  CUSTOM = 'custom',
}

const RELATION_VALUES = new Set<string>(Object.values(RelationType));

/** `RelationType(value)`: throws for an unknown value, as the Python enum does. */
export function relationType(value: string): RelationType {
  if (!RELATION_VALUES.has(value)) throw new Error(`'${value}' is not a valid RelationType`);
  return value as RelationType;
}

export class GraphNode {
  attributes: Record<string, unknown> = {};
  embedding: Float32Array | null = null;
  created_at = 0;
  updated_at = 0;
  metadata: Record<string, unknown> = {};
  content = '';
  summary = '';
  importance = 0.5;
  access_count = 0;
  last_accessed = 0;
  pinned = false;
  valid_until = 0;

  constructor(
    public id: string,
    public label: string,
    public node_type: string,
  ) {}

  toDict(): Record<string, unknown> {
    return {
      id: this.id,
      label: this.label,
      node_type: this.node_type,
      attributes: this.attributes,
      metadata: this.metadata,
      content: this.content,
      summary: this.summary,
      importance: this.importance,
      access_count: this.access_count,
      last_accessed: this.last_accessed,
      pinned: this.pinned,
      valid_until: this.valid_until,
    };
  }
}

export class GraphEdge {
  weight: number;
  confidence = 1;
  bidirectional = false;
  context: Record<string, unknown> = {};
  metadata: Record<string, unknown> = {};
  co_activations = 0;
  successful_co_activations = 0;
  last_strengthened = 0;
  last_decayed = 0;
  success_by_task_type: Record<string, number[]> = {};

  constructor(
    public source_id: string,
    public target_id: string,
    public relation_type: RelationType,
    weight = 1,
  ) {
    this.weight = Math.max(0, Math.min(1, weight));
  }

  toDict(): Record<string, unknown> {
    return {
      source_id: this.source_id,
      target_id: this.target_id,
      relation_type: this.relation_type,
      weight: this.weight,
      confidence: this.confidence,
      bidirectional: this.bidirectional,
      context: this.context,
      co_activations: this.co_activations,
      successful_co_activations: this.successful_co_activations,
      last_strengthened: this.last_strengthened,
      last_decayed: this.last_decayed,
      success_by_task_type: this.success_by_task_type,
    };
  }
}

export interface AddNodeOptions {
  attributes?: Record<string, unknown> | null;
  embedding?: Float32Array | null;
  content?: string;
  summary?: string;
  importance?: number;
  pinned?: boolean;
  valid_until?: number;
}

export interface AddEdgeOptions {
  weight?: number;
  confidence?: number;
  bidirectional?: boolean;
  context?: Record<string, unknown> | null;
}

/** `defaultdict(list)` lookup. */
function listOf<K, V>(map: Map<K, V[]>, key: K): V[] {
  let list = map.get(key);
  if (!list) {
    list = [];
    map.set(key, list);
  }
  return list;
}

export class KnowledgeGraph {
  nodes = new Map<string, GraphNode>();
  edges: GraphEdge[] = [];
  outgoing_edges = new Map<string, GraphEdge[]>();
  incoming_edges = new Map<string, GraphEdge[]>();
  nodes_by_type = new Map<string, Set<string>>();
  edges_by_type = new Map<RelationType, GraphEdge[]>();
  edge_count = 0;

  addNode(nodeId: string, label: string, nodeType: string, options: AddNodeOptions = {}): GraphNode {
    const {
      attributes = null,
      embedding = null,
      content = '',
      summary = '',
      importance = 0.5,
      pinned = false,
      valid_until = 0,
    } = options;
    const existing = this.nodes.get(nodeId);
    if (existing) {
      existing.label = label;
      existing.node_type = nodeType;
      if (attributes && Object.keys(attributes).length) Object.assign(existing.attributes, attributes);
      if (embedding) existing.embedding = embedding;
      if (content) existing.content = content;
      if (summary) existing.summary = summary;
      existing.importance = importance;
      existing.pinned = pinned;
      existing.valid_until = valid_until;
      return existing;
    }
    const node = new GraphNode(nodeId, label, nodeType);
    node.attributes = attributes ?? {};
    node.embedding = embedding;
    node.content = content;
    node.summary = summary;
    node.importance = importance;
    node.pinned = pinned;
    node.valid_until = valid_until;
    this.nodes.set(nodeId, node);
    let byType = this.nodes_by_type.get(nodeType);
    if (!byType) {
      byType = new Set();
      this.nodes_by_type.set(nodeType, byType);
    }
    byType.add(nodeId);
    return node;
  }

  addEdge(sourceId: string, targetId: string, relation: RelationType, options: AddEdgeOptions = {}): GraphEdge {
    const { weight = 1, confidence = 1, bidirectional = false, context = null } = options;
    if (!this.nodes.has(sourceId)) throw new Error(`Source node ${sourceId} not found`);
    if (!this.nodes.has(targetId)) throw new Error(`Target node ${targetId} not found`);
    const edge = new GraphEdge(sourceId, targetId, relation, weight);
    edge.confidence = confidence;
    edge.bidirectional = bidirectional;
    edge.context = context ?? {};
    this.edges.push(edge);
    listOf(this.outgoing_edges, sourceId).push(edge);
    listOf(this.incoming_edges, targetId).push(edge);
    listOf(this.edges_by_type, relation).push(edge);
    if (bidirectional) {
      // As in the original, the reverse edge is not indexed by type.
      const reverse = new GraphEdge(targetId, sourceId, relation, weight);
      reverse.confidence = confidence;
      reverse.context = context ?? {};
      this.edges.push(reverse);
      listOf(this.outgoing_edges, targetId).push(reverse);
      listOf(this.incoming_edges, sourceId).push(reverse);
    }
    this.edge_count = this.edges.length;
    return edge;
  }

  getNode(nodeId: string): GraphNode | undefined {
    return this.nodes.get(nodeId);
  }

  getNodesByType(nodeType: string): GraphNode[] {
    return [...(this.nodes_by_type.get(nodeType) ?? [])].map((id) => this.nodes.get(id) as GraphNode);
  }

  getNeighbors(nodeId: string, relation: RelationType | null = null, direction = 'outgoing'): GraphNode[] {
    const neighbors: GraphNode[] = [];
    if (direction === 'outgoing' || direction === 'both') {
      let edges = this.outgoing_edges.get(nodeId) ?? [];
      if (relation) edges = edges.filter((e) => e.relation_type === relation);
      for (const edge of edges) {
        const node = this.nodes.get(edge.target_id);
        if (node) neighbors.push(node);
      }
    }
    if (direction === 'incoming' || direction === 'both') {
      let edges = this.incoming_edges.get(nodeId) ?? [];
      if (relation) edges = edges.filter((e) => e.relation_type === relation);
      for (const edge of edges) {
        const node = this.nodes.get(edge.source_id);
        if (node) neighbors.push(node);
      }
    }
    return neighbors;
  }

  getStrongEdges(nodeId: string, minWeight = 0.6): GraphEdge[] {
    const strong = (this.outgoing_edges.get(nodeId) ?? []).filter((e) => e.weight >= minWeight);
    return strong.sort((a, b) => b.weight - a.weight);
  }

  getEdges(sourceId?: string | null, targetId?: string | null, relation?: RelationType | null): GraphEdge[] {
    let edges = this.edges;
    if (sourceId) edges = edges.filter((e) => e.source_id === sourceId);
    if (targetId) edges = edges.filter((e) => e.target_id === targetId);
    if (relation) edges = edges.filter((e) => e.relation_type === relation);
    return edges;
  }

  findPath(startId: string, endId: string, maxDepth = 3): [GraphNode, GraphEdge | null][] | null {
    if (!this.nodes.has(startId) || !this.nodes.has(endId)) return null;
    if (startId === endId) return [[this.nodes.get(startId) as GraphNode, null]];
    const queue: [string, [GraphNode, GraphEdge | null][]][] = [[startId, []]];
    const visited = new Set([startId]);
    while (queue.length) {
      const [currentId, path] = queue.shift() as [string, [GraphNode, GraphEdge | null][]];
      if (path.length >= maxDepth) continue;
      for (const edge of this.outgoing_edges.get(currentId) ?? []) {
        const step: [GraphNode, GraphEdge | null] = [this.nodes.get(currentId) as GraphNode, edge];
        if (edge.target_id === endId) return [...path, step, [this.nodes.get(endId) as GraphNode, null]];
        if (!visited.has(edge.target_id)) {
          visited.add(edge.target_id);
          queue.push([edge.target_id, [...path, step]]);
        }
      }
    }
    return null;
  }

  findSimilarNodes(nodeId: string, topK = 5, nodeType: string | null = null): [GraphNode, number][] {
    const reference = this.nodes.get(nodeId);
    if (!reference?.embedding) return [];
    const norm = (v: Float32Array) => Math.sqrt(v.reduce((s, x) => s + x * x, 0));
    const results: [GraphNode, number][] = [];
    for (const [id, node] of this.nodes) {
      if (id === nodeId) continue;
      if (nodeType && node.node_type !== nodeType) continue;
      if (!node.embedding) continue;
      let dot = 0;
      for (let i = 0; i < reference.embedding.length; i++) dot += (reference.embedding[i] ?? 0) * (node.embedding[i] ?? 0);
      results.push([node, dot / (norm(reference.embedding) * norm(node.embedding) + 1e-8)]);
    }
    results.sort((a, b) => b[1] - a[1]);
    return results.slice(0, topK);
  }

  getSubgraph(nodeIds: string[], includeEdgesBetween = true): [GraphNode[], GraphEdge[]] {
    const nodes = nodeIds.filter((id) => this.nodes.has(id)).map((id) => this.nodes.get(id) as GraphNode);
    const set = new Set(nodeIds);
    const edges = includeEdgesBetween ? this.edges.filter((e) => set.has(e.source_id) && set.has(e.target_id)) : [];
    return [nodes, edges];
  }

  getStatistics(): Record<string, unknown> {
    return {
      node_count: this.nodes.size,
      edge_count: this.edge_count,
      node_types: Object.fromEntries([...this.nodes_by_type].map(([t, ids]) => [t, ids.size])),
      relation_types: Object.fromEntries([...this.edges_by_type].map(([t, edges]) => [t, edges.length])),
    };
  }

  getStaleNodes(staleAccessDays = 90, highWeightThreshold = 0.7, now?: number): Record<string, unknown>[] {
    const at = now || Date.now() / 1000;
    const accessThreshold = at - staleAccessDays * 86400;
    const stale: Record<string, unknown>[] = [];
    for (const node of this.nodes.values()) {
      const reasons: string[] = [];
      if (node.valid_until > 0 && node.valid_until < at) reasons.push('expired');
      if (node.importance >= highWeightThreshold && node.last_accessed > 0 && node.last_accessed < accessThreshold) {
        reasons.push('high_weight_stale');
      }
      if (reasons.length) {
        stale.push({
          node_id: node.id,
          label: node.label,
          importance: node.importance,
          last_accessed: node.last_accessed,
          valid_until: node.valid_until,
          reasons,
        });
      }
    }
    return stale;
  }

  toDict(): Record<string, unknown> {
    return { nodes: [...this.nodes.values()].map((n) => n.toDict()), edges: this.edges.map((e) => e.toDict()) };
  }
}
