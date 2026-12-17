import { readdirSync, readFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { pyTitle } from '@/marketplace/common/py';
import { type GraphNode, KnowledgeGraph, RelationType } from '@/marketplace/hebbian/knowledge-graph';

/**
 * Markdown knowledge loader and node helpers. Port of `research_agent.hebbian.loader`.
 * EXPERIMENTAL: see the note in `knowledge-graph.ts`.
 */
export function slugify(title: string): string {
  return title
    .trim()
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

interface Entry {
  id: string;
  label: string;
  content: string;
  edges: [RelationType, string][];
  [key: string]: unknown;
}

export interface LoaderAddNodeOptions {
  nodeType?: string;
  summary?: string;
  importance?: number;
  edges?: [string, string][] | null;
  validUntil?: number;
}

export class KnowledgeLoader {
  loadDirectory(dirPath: string): KnowledgeGraph {
    const graph = new KnowledgeGraph();
    const files = readdirSync(dirPath)
      .filter((f) => f.endsWith('.md'))
      .sort();
    const deferred: [string, string, RelationType][] = [];
    for (const file of files) deferred.push(...this.loadFile(join(dirPath, file), graph));
    for (const [source, target, rel] of deferred) {
      if (graph.getNode(source) && graph.getNode(target)) {
        graph.addEdge(source, target, rel, { weight: 0.5, bidirectional: true });
      }
    }
    return graph;
  }

  loadFile(filePath: string, graph: KnowledgeGraph): [string, string, RelationType][] {
    const [parsedDomain, entries] = this.parseMarkdown(readFileSync(filePath, 'utf8'));
    const domain = parsedDomain || pyTitle(basename(filePath, extname(filePath)).replace(/_/g, ' '));
    const deferred: [string, string, RelationType][] = [];
    for (const entry of entries) {
      const node = graph.addNode(entry.id, entry.label, String(entry.type ?? 'fact'), {
        content: entry.content ?? '',
        summary: String(entry.summary ?? ''),
        importance: Number(entry.importance ?? 0.5),
        valid_until: Number(entry.valid_until ?? 0),
      });
      node.metadata.domain = domain;
      for (const [rel, target] of entry.edges) deferred.push([entry.id, target, rel]);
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
    const node = graph.addNode(nodeId, label, options.nodeType ?? 'fact', {
      content,
      summary: options.summary || label,
      importance: options.importance ?? 0.5,
      valid_until: options.validUntil ?? 0,
    });
    node.metadata.domain = domain;
    for (const [relStr, targetId] of options.edges ?? []) {
      const rel = RELATION_MAP[relStr.toUpperCase()] ?? RelationType.RELATED_TO;
      if (graph.getNode(targetId)) graph.addEdge(nodeId, targetId, rel, { weight: 0.5, bidirectional: true });
    }
    return node;
  }

  /** Instance alias so callers holding a loader can use it like the Python `self._loader.add_node`. */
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
    const touches = (e: { source_id: string; target_id: string }) => e.source_id === nodeId || e.target_id === nodeId;
    graph.edges = graph.edges.filter((e) => !touches(e));
    graph.outgoing_edges.delete(nodeId);
    graph.incoming_edges.delete(nodeId);
    for (const [id, list] of graph.outgoing_edges) graph.outgoing_edges.set(id, list.filter((e) => e.target_id !== nodeId));
    for (const [id, list] of graph.incoming_edges) graph.incoming_edges.set(id, list.filter((e) => e.source_id !== nodeId));
    for (const [rel, list] of graph.edges_by_type) graph.edges_by_type.set(rel, list.filter((e) => !touches(e)));
    graph.nodes.delete(nodeId);
    graph.nodes_by_type.get(node.node_type)?.delete(nodeId);
    graph.edge_count = graph.edges.length;
    return true;
  }

  parseMarkdown(content: string): [string, Entry[]] {
    const entries: Entry[] = [];
    let current: Entry | null = null;
    let domain = '';
    for (const line of content.split('\n')) {
      if (line.startsWith('# ') && !line.startsWith('## ')) {
        domain = line.slice(2).trim();
        continue;
      }
      if (line.startsWith('## ')) {
        if (current) {
          current.content = current.content.trim();
          entries.push(current);
        }
        const title = line.slice(3).trim();
        current = { id: slugify(title), label: title, content: '', edges: [] };
        continue;
      }
      if (!current) continue;
      const meta = /^- (\w+):\s*(.+)$/.exec(line);
      if (meta) {
        const key = meta[1] as string;
        const value = (meta[2] as string).trim();
        if (key === 'edges') current.edges = KnowledgeLoader.parseEdges(value);
        else if (key === 'importance' || key === 'valid_until') current[key] = Number(value);
        else current[key] = value;
        continue;
      }
      current.content += `${line}\n`;
    }
    if (current) {
      current.content = current.content.trim();
      entries.push(current);
    }
    return [domain, entries];
  }

  static parseEdges(edgeStr: string): [RelationType, string][] {
    const edges: [RelationType, string][] = [];
    for (const raw of edgeStr.split(',')) {
      const part = raw.trim();
      const colon = part.indexOf(':');
      if (colon < 0) continue;
      const rel = part.slice(0, colon).trim().toUpperCase();
      edges.push([RELATION_MAP[rel] ?? RelationType.RELATED_TO, part.slice(colon + 1).trim()]);
    }
    return edges;
  }
}
