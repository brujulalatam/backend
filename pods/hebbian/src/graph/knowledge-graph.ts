import { readFileSync, writeFileSync } from 'node:fs';

import { pyMax, pyMin, pyTime, pyTruthy, type Dict } from '@/py';

export const RelationType = {
  IS_A: 'is_a',
  PART_OF: 'part_of',
  HAS_A: 'has_a',
  RELATED_TO: 'related_to',
  SIMILAR_TO: 'similar_to',
  OPPOSITE_OF: 'opposite_of',
  CREATED_BY: 'created_by',
  USED_BY: 'used_by',
  DEPENDS_ON: 'depends_on',
  BEFORE: 'before',
  AFTER: 'after',
  DURING: 'during',
  LOCATED_IN: 'located_in',
  ADJACENT_TO: 'adjacent_to',
  CONTAINS: 'contains',
  ROUTES_TO: 'routes_to',
  QUERIES: 'queries',
  STORES: 'stores',
  REQUIRES: 'requires',
  ENABLES: 'enables',
  CONTRADICTS: 'contradicts',
  PRECEDES: 'precedes',
  ANALOGOUS_TO: 'analogous_to',
  CAUSES: 'causes',
  REFINES: 'refines',
  CUSTOM: 'custom',
} as const;

export type RelationType = (typeof RelationType)[keyof typeof RelationType];

const RELATION_VALUES = new Set<string>(Object.values(RelationType));

/** `RelationType(value)`: raises for values that are not a relation type. */
export function relationTypeFromValue(value: unknown): RelationType {
  if (typeof value === 'string' && RELATION_VALUES.has(value)) return value as RelationType;
  throw new Error(`${typeof value === 'string' ? `'${value}'` : String(value)} is not a valid RelationType`);
}

export type Embedding = Float32Array | number[];

export interface GraphNodeInit {
  id: string;
  label: string;
  nodeType: string;
  attributes?: Dict;
  embedding?: Embedding | null;
  createdAt?: number;
  updatedAt?: number;
  metadata?: Dict;
  content?: string;
  summary?: string;
  importance?: number;
  accessCount?: number;
  lastAccessed?: number;
  pinned?: boolean;
  validUntil?: number;
}

export class GraphNode {
  id: string;
  label: string;
  nodeType: string;
  attributes: Dict;
  embedding: Embedding | null;
  createdAt: number;
  updatedAt: number;
  metadata: Dict;
  content: string;
  summary: string;
  importance: number;
  accessCount: number;
  lastAccessed: number;
  pinned: boolean;
  validUntil: number;

  constructor(init: GraphNodeInit) {
    this.id = init.id;
    this.label = init.label;
    this.nodeType = init.nodeType;
    this.attributes = init.attributes ?? {};
    this.embedding = init.embedding ?? null;
    this.createdAt = init.createdAt ?? 0;
    this.updatedAt = init.updatedAt ?? 0;
    this.metadata = init.metadata ?? {};
    this.content = init.content ?? '';
    this.summary = init.summary ?? '';
    this.importance = init.importance ?? 0.5;
    this.accessCount = init.accessCount ?? 0;
    this.lastAccessed = init.lastAccessed ?? 0;
    this.pinned = init.pinned ?? false;
    this.validUntil = init.validUntil ?? 0;
  }

  getAttribute(key: string, fallback: unknown = null): unknown {
    return Object.hasOwn(this.attributes, key) ? this.attributes[key] : fallback;
  }

  setAttribute(key: string, value: unknown): void {
    this.attributes[key] = value;
  }

  toDict(): Dict {
    return {
      id: this.id,
      label: this.label,
      node_type: this.nodeType,
      attributes: this.attributes,
      metadata: this.metadata,
      content: this.content,
      summary: this.summary,
      importance: this.importance,
      access_count: this.accessCount,
      last_accessed: this.lastAccessed,
      pinned: this.pinned,
      valid_until: this.validUntil,
    };
  }
}

export interface GraphEdgeInit {
  sourceId: string;
  targetId: string;
  relationType: RelationType;
  weight?: number;
  confidence?: number;
  bidirectional?: boolean;
  context?: Dict;
  metadata?: Dict;
  coActivations?: number;
  successfulCoActivations?: number;
  lastStrengthened?: number;
  lastDecayed?: number;
  successByTaskType?: Record<string, number[]>;
}

export class GraphEdge {
  sourceId: string;
  targetId: string;
  relationType: RelationType;
  weight: number;
  confidence: number;
  bidirectional: boolean;
  context: Dict;
  metadata: Dict;
  coActivations: number;
  successfulCoActivations: number;
  lastStrengthened: number;
  lastDecayed: number;
  successByTaskType: Record<string, number[]>;

  constructor(init: GraphEdgeInit) {
    this.sourceId = init.sourceId;
    this.targetId = init.targetId;
    this.relationType = init.relationType;
    // __post_init__ clamps the initial weight to [0, 1].
    this.weight = pyMax(0.0, pyMin(1.0, init.weight ?? 1.0));
    this.confidence = init.confidence ?? 1.0;
    this.bidirectional = init.bidirectional ?? false;
    this.context = init.context ?? {};
    this.metadata = init.metadata ?? {};
    this.coActivations = init.coActivations ?? 0;
    this.successfulCoActivations = init.successfulCoActivations ?? 0;
    this.lastStrengthened = init.lastStrengthened ?? 0;
    this.lastDecayed = init.lastDecayed ?? 0;
    this.successByTaskType = init.successByTaskType ?? {};
  }

  toDict(): Dict {
    return {
      source_id: this.sourceId,
      target_id: this.targetId,
      relation_type: this.relationType,
      weight: this.weight,
      confidence: this.confidence,
      bidirectional: this.bidirectional,
      context: this.context,
      co_activations: this.coActivations,
      successful_co_activations: this.successfulCoActivations,
      last_strengthened: this.lastStrengthened,
      last_decayed: this.lastDecayed,
      success_by_task_type: this.successByTaskType,
    };
  }
}

export interface AddNodeOptions {
  attributes?: Dict | null;
  embedding?: Embedding | null;
  content?: string;
  summary?: string;
  importance?: number;
  pinned?: boolean;
  validUntil?: number;
}

export interface AddEdgeOptions {
  weight?: number;
  confidence?: number;
  bidirectional?: boolean;
  context?: Dict | null;
}

export interface StaleNode {
  node_id: string;
  label: string;
  importance: number;
  last_accessed: number;
  valid_until: number;
  reasons: string[];
}

/** Appends to a list in a map, creating it first (Python's `defaultdict(list)[key].append`). */
export function pushTo<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

export function removeOnce<T>(list: T[] | undefined, item: T): void {
  if (!list) return;
  const index = list.indexOf(item);
  if (index >= 0) list.splice(index, 1);
}

export class KnowledgeGraph {
  nodes = new Map<string, GraphNode>();
  edges: GraphEdge[] = [];
  outgoingEdges = new Map<string, GraphEdge[]>();
  incomingEdges = new Map<string, GraphEdge[]>();
  nodesByType = new Map<string, Set<string>>();
  edgesByType = new Map<RelationType, GraphEdge[]>();
  edgeCount = 0;

  addNode(nodeId: string, label: string, nodeType: string, options: AddNodeOptions = {}): GraphNode {
    const {
      attributes = null,
      embedding = null,
      content = '',
      summary = '',
      importance = 0.5,
      pinned = false,
      validUntil = 0.0,
    } = options;
    const existing = this.nodes.get(nodeId);
    if (existing) {
      existing.label = label;
      existing.nodeType = nodeType;
      if (attributes && pyTruthy(attributes)) Object.assign(existing.attributes, attributes);
      if (embedding !== null && embedding !== undefined) existing.embedding = embedding;
      if (pyTruthy(content)) existing.content = content;
      if (pyTruthy(summary)) existing.summary = summary;
      existing.importance = importance;
      existing.pinned = pinned;
      existing.validUntil = validUntil;
      return existing;
    }

    const node = new GraphNode({
      id: nodeId,
      label,
      nodeType,
      attributes: attributes && pyTruthy(attributes) ? attributes : {},
      embedding,
      content,
      summary,
      importance,
      pinned,
      validUntil,
    });
    this.nodes.set(nodeId, node);
    const ofType = this.nodesByType.get(nodeType);
    if (ofType) ofType.add(nodeId);
    else this.nodesByType.set(nodeType, new Set([nodeId]));
    return node;
  }

  addEdge(sourceId: string, targetId: string, relationType: RelationType, options: AddEdgeOptions = {}): GraphEdge {
    const { weight = 1.0, confidence = 1.0, bidirectional = false, context = null } = options;
    if (!this.nodes.has(sourceId)) throw new Error(`Source node ${sourceId} not found`);
    if (!this.nodes.has(targetId)) throw new Error(`Target node ${targetId} not found`);

    const edge = new GraphEdge({
      sourceId,
      targetId,
      relationType,
      weight,
      confidence,
      bidirectional,
      context: context && pyTruthy(context) ? context : {},
    });
    this.edges.push(edge);
    pushTo(this.outgoingEdges, sourceId, edge);
    pushTo(this.incomingEdges, targetId, edge);
    pushTo(this.edgesByType, relationType, edge);

    if (bidirectional) {
      const reverse = new GraphEdge({
        sourceId: targetId,
        targetId: sourceId,
        relationType,
        weight,
        confidence,
        bidirectional: false,
        context: context && pyTruthy(context) ? context : {},
      });
      this.edges.push(reverse);
      pushTo(this.outgoingEdges, targetId, reverse);
      pushTo(this.incomingEdges, sourceId, reverse);
    }

    this.edgeCount = this.edges.length;
    return edge;
  }

  getNode(nodeId: string): GraphNode | null {
    return this.nodes.get(nodeId) ?? null;
  }

  getNodesByType(nodeType: string): GraphNode[] {
    const ids = this.nodesByType.get(nodeType) ?? new Set<string>();
    return [...ids].map((id) => this.nodes.get(id) as GraphNode);
  }

  getNeighbors(nodeId: string, relationType: RelationType | null = null, direction = 'outgoing'): GraphNode[] {
    const neighbors: GraphNode[] = [];
    if (direction === 'outgoing' || direction === 'both') {
      let edges = this.outgoingEdges.get(nodeId) ?? [];
      if (relationType) edges = edges.filter((edge) => edge.relationType === relationType);
      for (const edge of edges) {
        const node = this.nodes.get(edge.targetId);
        if (node) neighbors.push(node);
      }
    }
    if (direction === 'incoming' || direction === 'both') {
      let edges = this.incomingEdges.get(nodeId) ?? [];
      if (relationType) edges = edges.filter((edge) => edge.relationType === relationType);
      for (const edge of edges) {
        const node = this.nodes.get(edge.sourceId);
        if (node) neighbors.push(node);
      }
    }
    return neighbors;
  }

  getStrongEdges(nodeId: string, minWeight = 0.6): GraphEdge[] {
    const edges = this.outgoingEdges.get(nodeId) ?? [];
    const strong = edges.filter((edge) => edge.weight >= minWeight);
    strong.sort((a, b) => b.weight - a.weight);
    return strong;
  }

  getEdges(sourceId: string | null = null, targetId: string | null = null, relationType: RelationType | null = null): GraphEdge[] {
    let edges = this.edges;
    if (sourceId) edges = edges.filter((edge) => edge.sourceId === sourceId);
    if (targetId) edges = edges.filter((edge) => edge.targetId === targetId);
    if (relationType) edges = edges.filter((edge) => edge.relationType === relationType);
    return edges;
  }

  findPath(startId: string, endId: string, maxDepth = 3): Array<[GraphNode, GraphEdge | null]> | null {
    const start = this.nodes.get(startId);
    const end = this.nodes.get(endId);
    if (!start || !end) return null;
    if (startId === endId) return [[start, null]];

    const queue: Array<[string, Array<[GraphNode, GraphEdge | null]>]> = [[startId, []]];
    const visited = new Set([startId]);
    while (queue.length > 0) {
      const [currentId, path] = queue.shift() as [string, Array<[GraphNode, GraphEdge | null]>];
      if (path.length >= maxDepth) continue;
      for (const edge of this.outgoingEdges.get(currentId) ?? []) {
        const targetId = edge.targetId;
        const current = this.nodes.get(currentId) as GraphNode;
        if (targetId === endId) {
          return [...path, [current, edge], [end, null]];
        }
        if (!visited.has(targetId)) {
          visited.add(targetId);
          queue.push([targetId, [...path, [current, edge]]]);
        }
      }
    }
    return null;
  }

  findSimilarNodes(nodeId: string, topK = 5, nodeType: string | null = null): Array<[GraphNode, number]> {
    const reference = this.nodes.get(nodeId);
    if (!reference || reference.embedding === null) return [];
    const refEmbedding = reference.embedding;
    const similarities: Array<[GraphNode, number]> = [];
    for (const [id, node] of this.nodes) {
      if (id === nodeId) continue;
      if (nodeType && node.nodeType !== nodeType) continue;
      if (node.embedding === null) continue;
      const similarity = dot(refEmbedding, node.embedding) / (norm(refEmbedding) * norm(node.embedding) + 1e-8);
      similarities.push([node, similarity]);
    }
    similarities.sort((a, b) => b[1] - a[1]);
    return similarities.slice(0, topK);
  }

  getSubgraph(nodeIds: string[], includeEdgesBetween = true): [GraphNode[], GraphEdge[]] {
    const nodes = nodeIds.filter((id) => this.nodes.has(id)).map((id) => this.nodes.get(id) as GraphNode);
    const edges: GraphEdge[] = [];
    if (includeEdgesBetween) {
      const idSet = new Set(nodeIds);
      for (const edge of this.edges) {
        if (idSet.has(edge.sourceId) && idSet.has(edge.targetId)) edges.push(edge);
      }
    }
    return [nodes, edges];
  }

  getStatistics(): Dict {
    const nodeTypes: Dict = {};
    for (const [type, ids] of this.nodesByType) nodeTypes[type] = ids.size;
    const relationTypes: Dict = {};
    for (const [type, edges] of this.edgesByType) relationTypes[type] = edges.length;
    return {
      node_count: this.nodes.size,
      edge_count: this.edgeCount,
      node_types: nodeTypes,
      relation_types: relationTypes,
    };
  }

  getStaleNodes(staleAccessDays = 90.0, highWeightThreshold = 0.7, now: number | null = null): StaleNode[] {
    const current = now || pyTime();
    const stale: StaleNode[] = [];
    const accessThreshold = current - staleAccessDays * 86400;
    for (const node of this.nodes.values()) {
      const reasons: string[] = [];
      if (node.validUntil > 0 && node.validUntil < current) reasons.push('expired');
      if (node.importance >= highWeightThreshold && node.lastAccessed > 0 && node.lastAccessed < accessThreshold) {
        reasons.push('high_weight_stale');
      }
      if (reasons.length > 0) {
        stale.push({
          node_id: node.id,
          label: node.label,
          importance: node.importance,
          last_accessed: node.lastAccessed,
          valid_until: node.validUntil,
          reasons,
        });
      }
    }
    return stale;
  }

  toDict(): Dict {
    return {
      nodes: [...this.nodes.values()].map((node) => node.toDict()),
      edges: this.edges.map((edge) => edge.toDict()),
    };
  }

  save(filepath: string): void {
    writeFileSync(filepath, JSON.stringify(this.toDict(), null, 2));
  }

  load(filepath: string): void {
    const graphDict = JSON.parse(readFileSync(filepath, 'utf8')) as { nodes: Dict[]; edges: Dict[] };

    this.nodes.clear();
    this.edges.length = 0;
    this.outgoingEdges.clear();
    this.incomingEdges.clear();
    this.nodesByType.clear();
    this.edgesByType.clear();

    for (const nodeDict of graphDict.nodes) {
      const node = this.addNode(nodeDict.id as string, nodeDict.label as string, nodeDict.node_type as string, {
        attributes: (dictGet(nodeDict, 'attributes', {}) as Dict) ?? null,
        content: dictGet(nodeDict, 'content', '') as string,
        summary: dictGet(nodeDict, 'summary', '') as string,
        importance: dictGet(nodeDict, 'importance', 0.5) as number,
        pinned: dictGet(nodeDict, 'pinned', false) as boolean,
        validUntil: dictGet(nodeDict, 'valid_until', 0.0) as number,
      });
      node.accessCount = dictGet(nodeDict, 'access_count', 0) as number;
      node.lastAccessed = dictGet(nodeDict, 'last_accessed', 0.0) as number;
    }

    for (const edgeDict of graphDict.edges) {
      const edge = this.addEdge(
        edgeDict.source_id as string,
        edgeDict.target_id as string,
        relationTypeFromValue(edgeDict.relation_type),
        {
          weight: dictGet(edgeDict, 'weight', 1.0) as number,
          confidence: dictGet(edgeDict, 'confidence', 1.0) as number,
          bidirectional: false,
          context: (dictGet(edgeDict, 'context', {}) as Dict) ?? null,
        },
      );
      edge.coActivations = dictGet(edgeDict, 'co_activations', 0) as number;
      edge.successfulCoActivations = dictGet(edgeDict, 'successful_co_activations', 0) as number;
      edge.lastStrengthened = dictGet(edgeDict, 'last_strengthened', 0.0) as number;
      edge.lastDecayed = dictGet(edgeDict, 'last_decayed', 0.0) as number;
      edge.successByTaskType = dictGet(edgeDict, 'success_by_task_type', {}) as Record<string, number[]>;
    }
  }
}

export function dictGet(dict: Dict, key: string, fallback: unknown): unknown {
  return Object.hasOwn(dict, key) ? dict[key] : fallback;
}

function dot(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let total = 0;
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i++) total += a[i] * b[i];
  return total;
}

function norm(a: ArrayLike<number>): number {
  return Math.sqrt(dot(a, a));
}
