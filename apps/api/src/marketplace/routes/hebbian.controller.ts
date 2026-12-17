import { Controller, Get, UseFilters } from '@nestjs/common';
import { pyHead, pyRound } from '@/marketplace/common/py';
import { IntrospectionEngine } from '@/marketplace/hebbian/introspection';
import { KnowledgeService } from '@/marketplace/hebbian/knowledge-store';
import { PersonalitySynthesizer } from '@/marketplace/hebbian/personality';
import { DetailExceptionFilter } from '@/marketplace/http/detail-exception.filter';

/**
 * Read-only views of the Hebbian knowledge graph. EXPERIMENTAL, as in the
 * original: the cross-session recall benchmark does not show the memory
 * helping yet (20% recall with it, 20% without).
 */
function codePoints(text: string): number {
  return Array.from(text).length;
}

@Controller('api')
@UseFilters(DetailExceptionFilter)
export class HebbianController {
  constructor(private readonly knowledgeService: KnowledgeService) {}

  /** Graph size, the strongest agent associations and extracted facts, and the personality snapshot. */
  @Get('hebbian')
  async status(): Promise<Record<string, unknown>> {
    const knowledge = await this.knowledgeService.load();
    if (!knowledge) return { nodes: 0, edges: 0, recent: [] };
    const graph = knowledge.graph;
    const nodesCount = graph.nodes.size;
    const edgesCount = graph.edges.length;

    const agentFindings: Record<string, unknown>[] = [];
    const extractedFacts: Record<string, unknown>[] = [];
    for (const node of graph.nodes.values()) {
      const source = String(node.metadata.source_url ?? '');
      if (source.startsWith('agent:')) {
        agentFindings.push({
          id: node.id,
          content: pyHead(node.content || node.label, 200),
          source,
          domain: node.metadata.domain ?? '',
          importance: node.importance,
          type: 'association',
        });
      } else if (node.metadata.domain && node.importance >= 0.5) {
        const label = node.label || '';
        const content = node.content || node.summary || label;
        if (content && codePoints(content) > 10) {
          extractedFacts.push({
            id: node.id,
            content: pyHead(content, 200),
            label: pyHead(label, 80),
            importance: node.importance,
            type: 'fact',
          });
        }
      }
    }
    const byImportance = (a: Record<string, unknown>, b: Record<string, unknown>) =>
      (b.importance as number) - (a.importance as number);
    agentFindings.sort(byImportance);
    extractedFacts.sort(byImportance);

    let personality: Record<string, unknown> | null = null;
    if (nodesCount >= 5) {
      try {
        const model = new IntrospectionEngine(graph).computeSelfModel();
        const snapshot = new PersonalitySynthesizer().synthesize(model);
        personality = {
          description: snapshot.description,
          strengths: snapshot.strengths,
          growth_areas: snapshot.growth_areas,
          reasoning_style: snapshot.reasoning_style,
        };
      } catch {
        personality = null;
      }
    }

    return {
      nodes: nodesCount,
      edges: edgesCount,
      agent_findings: agentFindings.slice(0, 5),
      extracted_facts: extractedFacts.slice(0, 10),
      personality,
    };
  }

  /** The whole graph for the visualisation; edges at or below 0.05 are left out. */
  @Get('hebbian/graph')
  async graph(): Promise<Record<string, unknown>> {
    const knowledge = await this.knowledgeService.load();
    if (!knowledge) return { nodes: [], edges: [] };
    const nodes: Record<string, unknown>[] = [];
    for (const [nodeId, node] of knowledge.graph.nodes) {
      const source = String(node.metadata.source_url ?? '');
      nodes.push({
        id: nodeId,
        label: pyHead(node.label || nodeId, 60),
        importance: node.importance,
        type: node.node_type ?? 'unknown',
        agent_source: source.startsWith('agent:') ? source.replaceAll('agent:', '') : null,
      });
    }
    const edges: Record<string, unknown>[] = [];
    for (const edge of knowledge.graph.edges) {
      if (edge.weight > 0.05) {
        edges.push({ source: edge.source_id, target: edge.target_id, weight: pyRound(edge.weight, 3) });
      }
    }
    return { nodes, edges };
  }
}
