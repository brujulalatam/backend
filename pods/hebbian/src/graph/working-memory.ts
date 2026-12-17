import { GraphNode, type KnowledgeGraph } from '@/graph/knowledge-graph';
import { pyLen, pyMax, pyTime, pyTruthy } from '@/py';

/** The text a node is measured by: `node.content or node.summary or node.label`. */
export function nodeText(node: GraphNode): string {
  if (pyTruthy(node.content)) return node.content;
  if (pyTruthy(node.summary)) return node.summary;
  return node.label;
}

/** `max(1, len(text) // 4)`. */
export function estimateTextTokens(text: unknown): number {
  const length = typeof text === 'string' ? pyLen(text) : Array.isArray(text) ? text.length : 0;
  return pyMax(1, Math.floor(length / 4));
}

export class WorkingMemoryBuffer {
  activeNodes: string[] = [];
  pinnedNodes = new Set<string>();
  dagInputs = new Set<string>();
  evictedThisSession: string[] = [];

  constructor(
    public graph: KnowledgeGraph,
    public tokenLimit = 3000,
  ) {}

  static estimateTokens(node: GraphNode): number {
    return estimateTextTokens(nodeText(node));
  }

  private totalTokens(): number {
    let total = 0;
    for (const id of this.activeNodes) {
      const node = this.graph.getNode(id);
      if (node) total += WorkingMemoryBuffer.estimateTokens(node);
    }
    return total;
  }

  pull(nodeIds: string[], dagInputs: string[] | null = null): GraphNode[] {
    if (dagInputs && dagInputs.length > 0) for (const id of dagInputs) this.dagInputs.add(id);

    const now = pyTime();
    const pulled: GraphNode[] = [];
    for (const id of nodeIds) {
      const node = this.graph.getNode(id);
      if (!node) continue;
      node.accessCount += 1;
      node.lastAccessed = now;
      if (!this.activeNodes.includes(id)) this.activeNodes.push(id);
      if (node.pinned) this.pinnedNodes.add(id);
      pulled.push(node);
    }

    while (this.totalTokens() > this.tokenLimit) {
      const evictable = this.getEvictable();
      if (evictable.length === 0) break;
      const victim = evictable[0];
      this.activeNodes.splice(this.activeNodes.indexOf(victim), 1);
      this.evictedThisSession.push(victim);
    }

    return pulled;
  }

  private getEvictable(): string[] {
    const candidates: Array<[string, number, number]> = [];
    for (const id of this.activeNodes) {
      if (this.dagInputs.has(id)) continue;
      if (this.pinnedNodes.has(id)) continue;
      const node = this.graph.getNode(id);
      if (node) candidates.push([id, node.importance, node.lastAccessed]);
    }
    candidates.sort((a, b) => a[1] - b[1] || a[2] - b[2]);
    return candidates.map((candidate) => candidate[0]);
  }

  evict(n = 1): string[] {
    const evicted: string[] = [];
    for (const id of this.getEvictable().slice(0, n)) {
      this.activeNodes.splice(this.activeNodes.indexOf(id), 1);
      this.evictedThisSession.push(id);
      evicted.push(id);
    }
    return evicted;
  }

  pin(nodeIds: string[]): void {
    for (const id of nodeIds) this.pinnedNodes.add(id);
  }

  unpin(nodeIds: string[]): void {
    for (const id of nodeIds) this.pinnedNodes.delete(id);
  }

  getState(): Record<string, unknown> {
    return {
      active_nodes: [...this.activeNodes],
      pinned_nodes: [...this.pinnedNodes],
      buffer_tokens_used: this.totalTokens(),
      buffer_tokens_limit: this.tokenLimit,
      evicted_this_session: [...this.evictedThisSession],
    };
  }

  getActiveContent(): string {
    const parts: string[] = [];
    for (const id of this.activeNodes) {
      const node = this.graph.getNode(id);
      if (node) parts.push(`[${node.id}] ${pyTruthy(node.content) ? node.content : node.summary}`);
    }
    return parts.join('\n');
  }
}
