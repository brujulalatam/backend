import { defineEndpoint, PUBLIC } from '@brujula/http';
import { KnowledgeGraphSchema, KnowledgeSummarySchema } from '@/modules/knowledge/knowledge.schemas';

export const KNOWLEDGE = {
  path: 'knowledge',
  title: 'Knowledge',
  description: 'What the agents left behind, as a graph of ideas. Experimental: it is there to look at, and no payment or verdict depends on it.',
};

export const getKnowledge = defineEndpoint({
  method: 'GET',
  path: '/',
  summary: 'See what was learned',
  description: 'The size of the graph, its strongest findings and facts, and a short portrait once there are at least five ideas. Everything is empty before the first job.',
  access: PUBLIC,
  answer: KnowledgeSummarySchema,
  message: 'What was learned',
});

export const getKnowledgeGraph = defineEndpoint({
  method: 'GET',
  path: '/graph',
  summary: 'See the whole graph',
  description: 'Every idea and every connection that is not negligible, ready to draw.',
  access: PUBLIC,
  answer: KnowledgeGraphSchema,
  message: 'The graph',
});
