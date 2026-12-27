import { doc } from '@brujula/http';
import { z } from 'zod';
import type { Fact, Finding, GraphEdge, GraphNode, KnowledgeGraphView, KnowledgeSummary, Personality } from '@/modules/knowledge/knowledge.interfaces';

const id = (description: string) => doc(z.string(), description, 'n-41c2');
const importance = doc(z.number(), 'How much it weighs, from 0 to 1.', 0.72);

const FindingSchema = z
  .object({
    id: id('The node of the graph.'),
    content: doc(z.string(), 'What was found, up to 200 characters.', 'Three wallets charge no fee of their own'),
    source: doc(z.string(), 'Where it came from.', 'agent:research-agent'),
    domain: doc(z.string(), 'What it is about.', 'payments'),
    importance,
  })
  .meta({ id: 'KnowledgeFinding' }) satisfies z.ZodType<Finding>;

const FactSchema = z
  .object({
    id: id('The node of the graph.'),
    label: doc(z.string(), 'A short name.', 'Network fee'),
    content: doc(z.string(), 'The fact, up to 200 characters.', 'A Stellar transaction costs 100 stroops'),
    importance,
  })
  .meta({ id: 'KnowledgeFact' }) satisfies z.ZodType<Fact>;

const PersonalitySchema = z
  .object({
    description: doc(z.string(), 'In a few sentences.', 'Curious about payments and careful with sources.'),
    strengths: doc(z.array(z.string()), 'What it knows best.', ['payments']),
    growth_areas: doc(z.array(z.string()), 'What it knows least.', ['law']),
    reasoning_style: doc(z.string(), 'How it connects ideas.', 'associative'),
  })
  .meta({ id: 'KnowledgePersonality' }) satisfies z.ZodType<Personality>;

export const KnowledgeSummarySchema = z
  .object({
    nodes: doc(z.number().int(), 'How many ideas there are.', 128),
    edges: doc(z.number().int(), 'How many connections between them.', 342),
    agent_findings: doc(z.array(FindingSchema), 'The five strongest things agents left.'),
    extracted_facts: doc(z.array(FactSchema), 'The ten strongest facts.'),
    personality: PersonalitySchema.nullable(),
  })
  .meta({ id: 'KnowledgeSummary' }) satisfies z.ZodType<KnowledgeSummary>;

const NodeSchema = z
  .object({
    id: id('Its id.'),
    label: doc(z.string(), 'A short name.', 'Network fee'),
    importance,
    type: doc(z.string(), 'What kind of idea it is.', 'concept'),
    agent_source: doc(z.string().nullable(), 'The agent it came from, if one did.', 'research-agent'),
  })
  .meta({ id: 'KnowledgeNode' }) satisfies z.ZodType<GraphNode>;

const EdgeSchema = z
  .object({
    source: id('One end.'),
    target: id('The other end.'),
    weight: doc(z.number(), 'How strong it is, from 0 to 1.', 0.418),
  })
  .meta({ id: 'KnowledgeEdge' }) satisfies z.ZodType<GraphEdge>;

export const KnowledgeGraphSchema = z
  .object({
    nodes: doc(z.array(NodeSchema), 'Every idea.'),
    edges: doc(z.array(EdgeSchema), 'Every connection stronger than 0.05.'),
  })
  .meta({ id: 'KnowledgeGraph' }) satisfies z.ZodType<KnowledgeGraphView>;
