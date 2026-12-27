export interface Finding {
  id: string;
  content: string;
  /** The agent it came from. */
  source: string;
  domain: string;
  importance: number;
}

export interface Fact {
  id: string;
  label: string;
  content: string;
  importance: number;
}

export interface Personality {
  description: string;
  strengths: string[];
  growth_areas: string[];
  reasoning_style: string;
}

export interface KnowledgeSummary {
  nodes: number;
  edges: number;
  agent_findings: Finding[];
  extracted_facts: Fact[];
  /** Null while the graph is too small to say anything. */
  personality: Personality | null;
}

export interface GraphNode {
  id: string;
  label: string;
  importance: number;
  type: string;
  agent_source: string | null;
}

export interface GraphEdge {
  source: string;
  target: string;
  weight: number;
}

export interface KnowledgeGraphView {
  nodes: GraphNode[];
  edges: GraphEdge[];
}
