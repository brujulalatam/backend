import { readdirSync, readFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';

import { type GraphNode, KnowledgeGraph, RelationType } from '@/graph/knowledge-graph';
import { pyFloat, pyStrip, pyTruthy, pyTypeName } from '@/py';

function slugify(title: string): string {
  return pyStrip(title)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

const RELATION_MAP: Record<string, RelationType> = {
  REQUIRES: RelationType.REQUIRES,
  ENABLES: RelationType.ENABLES,
  CONTRADICTS: RelationType.CONTRADICTS,
  PRECEDES: RelationType.PRECEDES,
  ANALOGOUS_TO: RelationType.ANALOGOUS_TO,
  CAUSES: RelationType.CAUSES,
  REFINES: RelationType.REFINES,
  IS_A: RelationType.IS_A,
  PART_OF: RelationType.PART_OF,
  HAS_A: RelationType.HAS_A,
  RELATED_TO: RelationType.RELATED_TO,
  SIMILAR_TO: RelationType.SIMILAR_TO,
  DEPENDS_ON: RelationType.DEPENDS_ON,
};

/** `_RELATION_MAP.get(rel_str.upper(), RelationType.RELATED_TO)`. */
export function relationFromString(relation: unknown): RelationType {
  if (typeof relation !== 'string') throw new TypeError(`'${pyTypeName(relation)}' object has no attribute 'upper'`);
  const key = relation.toUpperCase();
  return Object.hasOwn(RELATION_MAP, key) ? RELATION_MAP[key] : RelationType.RELATED_TO;
}

interface MarkdownEntry {
  id: string;
  label: string;
  content: string;
  edges: Array<[RelationType, string]>;
  [key: string]: unknown;
}

export interface LoaderAddNodeOptions {
  nodeType?: string;
  summary?: string;
  importance?: number;
  edges?: Array<[unknown, string]> | null;
  validUntil?: number;
}

/** Python's `str.title()` for the domain fallback. */
function titleCase(text: string): string {
  return text.toLowerCase().replace(/(^|[^a-zA-Z])([a-z])/g, (_match, before: string, letter: string) => before + letter.toUpperCase());
}

export class KnowledgeLoader {
  loadDirectory(dirPath: string): KnowledgeGraph {
    const graph = new KnowledgeGraph();
    const mdFiles = readdirSync(dirPath)
      .filter((name) => name.endsWith('.md'))
      .sort()
      .map((name) => join(dirPath, name));
    const deferred: Array<[string, string, RelationType]> = [];
    for (const file of mdFiles) deferred.push(...this.loadFile(file, graph));
    for (const [sourceId, targetId, relationType] of deferred) {
      if (graph.getNode(sourceId) && graph.getNode(targetId)) {
        graph.addEdge(sourceId, targetId, relationType, { weight: 0.5, bidirectional: true });
      }
    }
    return graph;
  }

  loadFile(filePath: string, graph: KnowledgeGraph): Array<[string, string, RelationType]> {
    const content = readFileSync(filePath, 'utf8');
    const [parsedDomain, entries] = this.parseMarkdown(content);
    let domain = parsedDomain;
    if (!domain) domain = titleCase(basename(filePath, extname(filePath)).replace(/_/g, ' '));

    const deferred: Array<[string, string, RelationType]> = [];
    for (const entry of entries) {
      const nodeId = entry.id;
      const node = graph.addNode(nodeId, entry.label, (entry.type as string | undefined) ?? 'fact', {
        content: entry.content ?? '',
        summary: (entry.summary as string | undefined) ?? '',
        importance: pyFloat(entry.importance ?? 0.5),
        validUntil: pyFloat(entry.valid_until ?? 0.0),
      });
      node.metadata.domain = domain;
      for (const [relationType, targetId] of entry.edges ?? []) deferred.push([nodeId, targetId, relationType]);
    }
    return deferred;
  }

  static addNode(
    graph: KnowledgeGraph,
    nodeId: string,
    label: string,
    content: string,
    domain: string,
    options: LoaderAddNodeOptions = {},
  ): GraphNode {
    const { nodeType = 'fact', summary = '', importance = 0.5, edges = null, validUntil = 0.0 } = options;
    const node = graph.addNode(nodeId, label, nodeType, {
      content,
      summary: pyTruthy(summary) ? summary : label,
      importance,
      validUntil,
    });
    node.metadata.domain = domain;

    if (edges && edges.length > 0) {
      for (const [relation, targetId] of edges) {
        const relationType = relationFromString(relation);
        if (graph.getNode(targetId)) {
          graph.addEdge(nodeId, targetId, relationType, { weight: 0.5, bidirectional: true });
        }
      }
    }
    return node;
  }

  /** Instance alias of the static `addNode`, as Python allows calling a staticmethod on an instance. */
  addNode(
    graph: KnowledgeGraph,
    nodeId: string,
    label: string,
    content: string,
    domain: string,
    options: LoaderAddNodeOptions = {},
  ): GraphNode {
    return KnowledgeLoader.addNode(graph, nodeId, label, content, domain, options);
  }

  static removeNode(graph: KnowledgeGraph, nodeId: string): boolean {
    const node = graph.nodes.get(nodeId);
    if (!node) return false;

    graph.edges = graph.edges.filter((edge) => edge.sourceId !== nodeId && edge.targetId !== nodeId);
    graph.outgoingEdges.delete(nodeId);
    graph.incomingEdges.delete(nodeId);
    for (const [id, edges] of graph.outgoingEdges) graph.outgoingEdges.set(id, edges.filter((edge) => edge.targetId !== nodeId));
    for (const [id, edges] of graph.incomingEdges) graph.incomingEdges.set(id, edges.filter((edge) => edge.sourceId !== nodeId));
    for (const [type, edges] of graph.edgesByType) {
      graph.edgesByType.set(
        type,
        edges.filter((edge) => edge.sourceId !== nodeId && edge.targetId !== nodeId),
      );
    }

    graph.nodes.delete(nodeId);
    graph.nodesByType.get(node.nodeType)?.delete(nodeId);
    graph.edgeCount = graph.edges.length;
    return true;
  }

  parseMarkdown(content: string): [string, MarkdownEntry[]] {
    const entries: MarkdownEntry[] = [];
    let current: MarkdownEntry | null = null;
    let domain = '';

    for (const line of content.split('\n')) {
      if (line.startsWith('# ') && !line.startsWith('## ')) {
        domain = pyStrip(line.slice(2));
        continue;
      }

      if (line.startsWith('## ')) {
        if (current !== null) {
          current.content = pyStrip(current.content);
          entries.push(current);
        }
        const title = pyStrip(line.slice(3));
        current = { id: slugify(title), label: title, content: '', edges: [] };
        continue;
      }

      if (current === null) continue;

      const meta = /^- ([\p{L}\p{N}_]+):\s*([^\n]+)$/u.exec(line);
      if (meta) {
        const key = meta[1];
        const value = pyStrip(meta[2]);
        if (key === 'edges') current.edges = KnowledgeLoader.parseEdges(value);
        else if (key === 'importance' || key === 'valid_until') current[key] = pyFloat(value);
        else current[key] = value;
        continue;
      }

      current.content += `${line}\n`;
    }

    if (current !== null) {
      current.content = pyStrip(current.content);
      entries.push(current);
    }
    return [domain, entries];
  }

  static parseEdges(edgeText: string): Array<[RelationType, string]> {
    const edges: Array<[RelationType, string]> = [];
    for (const rawPart of edgeText.split(',')) {
      const part = pyStrip(rawPart);
      if (!part.includes(':')) continue;
      const separator = part.indexOf(':');
      const relation = pyStrip(part.slice(0, separator)).toUpperCase();
      const target = pyStrip(part.slice(separator + 1));
      edges.push([Object.hasOwn(RELATION_MAP, relation) ? RELATION_MAP[relation] : RelationType.RELATED_TO, target]);
    }
    return edges;
  }
}
