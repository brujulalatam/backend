import { Injectable, Logger } from '@nestjs/common';
import { pyHead, pyRound } from '@/marketplace/common/py';
import { IntrospectionEngine } from '@/marketplace/hebbian/introspection';
import type { GraphNode, KnowledgeGraph } from '@/marketplace/hebbian/knowledge-graph';
import { KnowledgeService as KnowledgeMemory } from '@/marketplace/hebbian/knowledge-store';
import { PersonalitySynthesizer } from '@/marketplace/hebbian/personality';
import type { Fact, Finding, KnowledgeGraphView, KnowledgeSummary, Personality } from '@/modules/knowledge/knowledge.interfaces';

const FROM_AGENT = 'agent:';
const MIN_NODES_FOR_PERSONALITY = 5;

@Injectable()
export class KnowledgeService {
  private readonly logger = new Logger('Knowledge');

  constructor(private readonly memory: KnowledgeMemory) {}

  async summary(): Promise<KnowledgeSummary> {
    const graph = (await this.memory.load())?.graph;
    if (!graph) return { nodes: 0, edges: 0, agent_findings: [], extracted_facts: [], personality: null };
    const nodes = [...graph.nodes.values()].sort((a, b) => b.importance - a.importance);
    return {
      nodes: graph.nodes.size,
      edges: graph.edges.length,
      agent_findings: nodes.filter(isFinding).slice(0, 5).map(findingOf),
      extracted_facts: nodes.filter((node) => !isFinding(node)).flatMap(factOf).slice(0, 10),
      personality: graph.nodes.size < MIN_NODES_FOR_PERSONALITY ? null : await this.personality(graph),
    };
  }

  async graph(): Promise<KnowledgeGraphView> {
    const graph = (await this.memory.load())?.graph;
    if (!graph) return { nodes: [], edges: [] };
    return {
      nodes: [...graph.nodes].map(([id, node]) => ({
        id,
        label: pyHead(node.label || id, 60),
        importance: node.importance,
        type: node.node_type ?? 'unknown',
        agent_source: isFinding(node) ? sourceOf(node).slice(FROM_AGENT.length) : null,
      })),
      edges: graph.edges
        .filter((edge) => edge.weight > 0.05)
        .map((edge) => ({ source: edge.source_id, target: edge.target_id, weight: pyRound(edge.weight, 3) })),
    };
  }

  /** A nicety over the graph: when it cannot be made, the rest is shown without it. */
  private async personality(graph: KnowledgeGraph): Promise<Personality | null> {
    const synthesize = async () => new PersonalitySynthesizer().synthesize(new IntrospectionEngine(graph).computeSelfModel());
    const snapshot = await synthesize().catch((error: unknown) => {
      this.logger.warn(`No portrait of the knowledge: ${String(error)}`);
      return null;
    });
    if (!snapshot) return null;
    const { description, strengths, growth_areas, reasoning_style } = snapshot;
    return { description, strengths, growth_areas, reasoning_style };
  }
}

const sourceOf = (node: GraphNode) => String(node.metadata.source_url ?? '');
const isFinding = (node: GraphNode) => sourceOf(node).startsWith(FROM_AGENT);

function findingOf(node: GraphNode): Finding {
  return {
    id: node.id,
    content: pyHead(node.content || node.label, 200),
    source: sourceOf(node),
    domain: String(node.metadata.domain ?? ''),
    importance: node.importance,
  };
}

/** Only what is worth showing: about something, weighty and longer than a word. */
function factOf(node: GraphNode): Fact[] {
  const label = node.label || '';
  const content = node.content || node.summary || label;
  if (!node.metadata.domain || node.importance < 0.5 || content.length <= 10) return [];
  return [{ id: node.id, label: pyHead(label, 80), content: pyHead(content, 200), importance: node.importance }];
}
