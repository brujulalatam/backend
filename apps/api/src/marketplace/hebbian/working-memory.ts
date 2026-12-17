import type { GraphNode, KnowledgeGraph } from '@/marketplace/hebbian/knowledge-graph';

/**
 * Token-bounded working memory. Port of `research_agent.hebbian.working_memory`.
 * EXPERIMENTAL: see the note in `knowledge-graph.ts`.
 */

/** Python `len(str)`: code points, not UTF-16 units. */
export function codePointLength(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0xdc00 || c > 0xdfff) n += 1;
  }
  return n;
}

export function estimateTokens(node: GraphNode): number {
  return Math.max(1, Math.floor(codePointLength(node.content || node.summary || node.label) / 4));
}

export class WorkingMemoryBuffer {
  active_nodes: string[] = [];
  pinned_nodes = new Set<string>();
  dag_inputs = new Set<string>();
  evicted_this_session: string[] = [];

  constructor(
    readonly graph: KnowledgeGraph,
    readonly tokenLimit = 3000,
  ) {}

  private totalTokens(): number {
    let total = 0;
    for (const id of this.active_nodes) {
      const node = this.graph.getNode(id);
      if (node) total += estimateTokens(node);
    }
    return total;
  }

  pull(nodeIds: string[], dagInputs: string[] | null = null): GraphNode[] {
    if (dagInputs?.length) for (const id of dagInputs) this.dag_inputs.add(id);
    const now = Date.now() / 1000;
    const pulled: GraphNode[] = [];
    for (const id of nodeIds) {
      const node = this.graph.getNode(id);
      if (!node) continue;
      node.access_count += 1;
      node.last_accessed = now;
      if (!this.active_nodes.includes(id)) this.active_nodes.push(id);
      if (node.pinned) this.pinned_nodes.add(id);
      pulled.push(node);
    }
    while (this.totalTokens() > this.tokenLimit) {
      const evictable = this.getEvictable();
      if (!evictable.length) break;
      const victim = evictable[0] as string;
      this.active_nodes.splice(this.active_nodes.indexOf(victim), 1);
      this.evicted_this_session.push(victim);
    }
    return pulled;
  }

  private getEvictable(): string[] {
    const candidates: [string, number, number][] = [];
    for (const id of this.active_nodes) {
      if (this.dag_inputs.has(id) || this.pinned_nodes.has(id)) continue;
      const node = this.graph.getNode(id);
      if (node) candidates.push([id, node.importance, node.last_accessed]);
    }
    candidates.sort((a, b) => a[1] - b[1] || a[2] - b[2]);
    return candidates.map((c) => c[0]);
  }

  evict(n = 1): string[] {
    const evicted: string[] = [];
    for (const id of this.getEvictable().slice(0, n)) {
      this.active_nodes.splice(this.active_nodes.indexOf(id), 1);
      this.evicted_this_session.push(id);
      evicted.push(id);
    }
    return evicted;
  }

  pin(nodeIds: string[]): void {
    for (const id of nodeIds) this.pinned_nodes.add(id);
  }

  unpin(nodeIds: string[]): void {
    for (const id of nodeIds) this.pinned_nodes.delete(id);
  }

  getState(): Record<string, unknown> {
    return {
      active_nodes: [...this.active_nodes],
      pinned_nodes: [...this.pinned_nodes],
      buffer_tokens_used: this.totalTokens(),
      buffer_tokens_limit: this.tokenLimit,
      evicted_this_session: [...this.evicted_this_session],
    };
  }

  getActiveContent(): string {
    const parts: string[] = [];
    for (const id of this.active_nodes) {
      const node = this.graph.getNode(id);
      if (node) parts.push(`[${node.id}] ${node.content || node.summary}`);
    }
    return parts.join('\n');
  }
}
