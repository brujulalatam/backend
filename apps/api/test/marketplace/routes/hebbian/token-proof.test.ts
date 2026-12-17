import { describe, expect, it } from 'vitest';
import { extractionPrompt } from '@/marketplace/hebbian/extractor';
import { KnowledgeGraph } from '@/marketplace/hebbian/knowledge-graph';
import { ResearchKnowledgeStore } from '@/marketplace/hebbian/knowledge-store';
import { chatCompletion, openRouter } from '@/marketplace/llm/provider';
import { countEdges, freshPersistence, maxEdgeWeight } from '@test/marketplace/routes/hebbian/helpers';
import { FakeHttp, json } from '@test/marketplace/support/app';

/**
 * Port of the non-live part of agent/tests/test_hebbian_token_proof.py. The
 * original ran three turns against OpenRouter (skipped without
 * OPENROUTER_API_KEY): retrieve from the Hebbian graph, answer with the
 * retrieved context, ingest the answer (LLM fact extraction), and check that
 * hits, nodes and edge weights grow. The LLM is faked here at
 * https://openrouter.ai/api/v1/chat/completions, deterministically:
 *
 * - an answer prompt is answered by quoting the first retrieved fact (so the
 *   "used Hebbian facts" check verifies that the retrieved context reaches
 *   the prompt, not that a model reads it);
 * - an extraction prompt returns one new fact per question (EXTRACTIONS).
 *
 * What remains under test is the store pipeline: search, extraction through
 * the provider client, edge creation and strengthening, persistence. The
 * same fake run through the Python ResearchKnowledgeStore gives the
 * per-turn numbers in PYTHON_REFERENCE, which the port must reproduce.
 */
const MODEL = 'google/gemini-2.0-flash-001';

// Questions about a fictional system: a fact cited back must come from the graph.
const QUESTIONS = [
  'What is the Vortex Protocol and how does its Cascade Ledger handle transaction finality?',
  "How does Vortex's Phantom Gas model work compared to traditional blockchain fees?",
  "What are the security implications of Vortex's Drift Consensus mechanism?",
];

const SEED_FACTS = [
  {
    content:
      'The Vortex Protocol uses a Cascade Ledger architecture where transactions flow through three confirmation tiers: Flash (0.4s, probabilistic), ' +
      'Ripple (2.1s, economic finality), and Bedrock (7.3s, absolute finality). Each tier uses a different validator set selected by Drift Consensus. ' +
      'The Cascade Ledger achieves 14,200 TPS at the Flash tier.',
    importance: 0.8,
  },
  {
    content:
      'Vortex replaces traditional gas fees with Phantom Gas — a virtual resource that is pre-allocated to accounts based on their staking weight. ' +
      "Phantom Gas is never actually spent; instead, it temporarily 'dims' during transaction execution and regenerates at a rate of 42 units per block " +
      '(1 block = 0.8s). The base cost of a simple transfer is 0.00042 VTX, paid in the native token. Heavy computation dims more Phantom Gas, ' +
      'throttling throughput for that account.',
    importance: 0.7,
  },
  {
    content:
      "Drift Consensus is Vortex's novel BFT variant where validator selection shifts ('drifts') every 128 blocks based on a VRF-weighted lottery. " +
      'Validators must post a collateral of 50,000 VTX and run Temporal Anchors — cryptographic timestamps that prevent long-range attacks. ' +
      'The protocol tolerates up to 38% Byzantine validators (higher than the standard 33%) by requiring Temporal Anchor agreement across 3 consecutive epochs.',
    importance: 0.6,
  },
  {
    content:
      "Vortex implements ZK State Pruning where old state is compressed into zero-knowledge proofs every 10,000 blocks (the 'Compaction Epoch'). " +
      'Full nodes only need to store the last 3 Compaction Epochs plus the ZK proof chain. This reduces node storage requirements to approximately ' +
      '12 GB regardless of total chain history. The pruning ceremony uses Plonky3 recursion.',
    importance: 0.65,
  },
];

/** The fake extractor's answer for each question (one new atomic fact per turn). */
const EXTRACTIONS = [
  [
    {
      id: 'cascade_finality_tiers',
      label: 'Cascade Finality Tiers',
      content: 'The Cascade Ledger reaches absolute finality at the Bedrock tier after 7.3 seconds, with validators chosen by Drift Consensus.',
      summary: 'Bedrock tier gives absolute finality',
      node_type: 'fact',
      importance: 0.7,
      edges: [],
    },
  ],
  [
    {
      id: 'phantom_gas_throttling',
      label: 'Phantom Gas Throttling',
      content: 'Phantom Gas throttling limits heavy computation per account, a security mechanism against spam alongside Drift Consensus.',
      summary: 'Phantom Gas throttles heavy accounts',
      node_type: 'fact',
      importance: 0.7,
      edges: [],
    },
  ],
  [
    {
      id: 'drift_security_model',
      label: 'Drift Security Model',
      content: 'Drift Consensus security relies on Temporal Anchors to stop long-range attacks and tolerates 38% Byzantine validators.',
      summary: 'Temporal Anchors secure Drift Consensus',
      node_type: 'fact',
      importance: 0.7,
      edges: [],
    },
  ],
];

/** The Python ResearchKnowledgeStore with the same fake LLM, turn by turn. */
const PYTHON_REFERENCE = [
  { hits: 3, newIds: ['cascade_finality_tiers'], nodes: 5, edges: 9, maxWeight: 0.5046875 },
  { hits: 4, newIds: ['phantom_gas_throttling'], nodes: 6, edges: 20, maxWeight: 0.5046875 },
  { hits: 5, newIds: ['drift_security_model'], nodes: 7, edges: 29, maxWeight: 0.516405223 },
];

// Fabricated keywords: their appearance in an answer proves retrieved context.
const KEYWORDS = [
  'cascade ledger', '7.3', '14,200', 'phantom gas', '0.00042', 'dims', 'regenerates', 'drift consensus', 'temporal anchor',
  '50,000 vtx', '38%', 'compaction epoch', 'plonky3', '12 gb', 'flash', 'ripple', 'bedrock',
];

interface TurnMetrics {
  knowledgeHits: number;
  usedHebbianFacts: boolean;
  extractionCalls: number;
  newIds: string[];
  totalNodes: number;
  totalEdges: number;
  maxEdgeWeight: number;
}

/** The fake OpenRouter: chat completions answered from the prompt. */
function fakeLlm(): { http: FakeHttp; extractionCalls: () => number } {
  const http = new FakeHttp();
  let extraction = 0;
  http.on('POST', 'https://openrouter.ai/api/v1/chat/completions', (_, init) => {
    const body = JSON.parse(String(init.body)) as { model: string; messages: { content: string }[] };
    const prompt = body.messages[0]?.content ?? '';
    let content: string;
    if (prompt.includes('## Answer produced:')) {
      extraction += 1;
      const turn = QUESTIONS.findIndex((q) => prompt.includes(`## Question asked:\n${q}\n`));
      content = turn >= 0 ? JSON.stringify(EXTRACTIONS[turn]) : '[]';
    } else if (prompt.includes('## Retrieved Knowledge')) {
      const first = prompt.split('\n').find((line) => line.startsWith('- ')) ?? '- ';
      content = `Based on the retrieved knowledge: ${first.slice(2, 162)}`;
    } else {
      content = 'I do not know.';
    }
    return json({ choices: [{ message: { content } }], usage: { prompt_tokens: Math.floor(prompt.length / 4), completion_tokens: 40 } });
  });
  return { http, extractionCalls: () => extraction };
}

describe('Hebbian multi-turn token proof (faked LLM)', () => {
  it('hits, nodes and edge weights grow across turns, and answers cite retrieved facts', async () => {
    const provider = { ...openRouter({ OPENROUTER_API_KEY: 'test-key' }), model: MODEL };
    const { http, extractionCalls } = fakeLlm();
    const store = new ResearchKnowledgeStore(new KnowledgeGraph(), await freshPersistence(), provider, http.fetch);
    for (const fact of SEED_FACTS) await store.storeFinding(fact.content, '', fact.importance);

    const metrics: TurnMetrics[] = [];
    for (const question of QUESTIONS) {
      const before = extractionCalls();
      // Free graph retrieval, zero LLM cost
      const hits = store.search(question, 5);
      const knowledgeContext = hits.length
        ? ['## Retrieved Knowledge (from Hebbian graph):', ...hits.map((hit) => `- ${hit.content}`)].join('\n')
        : '';
      const prompt = knowledgeContext
        ? `${knowledgeContext}\n\nUsing the above retrieved knowledge, answer this question. ` +
          `Reference specific facts from the retrieved knowledge in your answer.\n\nQuestion: ${question}`
        : `Answer concisely: ${question}`;
      const answer =
        (await chatCompletion(
          provider,
          { model: MODEL, messages: [{ role: 'user', content: prompt }], temperature: 0.2, max_tokens: 300 },
          { fetch: http.fetch },
        )) ?? '';
      const lower = answer.toLowerCase();
      const newIds = await store.ingest(question, answer, hits.map((hit) => hit.id));
      metrics.push({
        knowledgeHits: hits.length,
        usedHebbianFacts: KEYWORDS.some((keyword) => lower.includes(keyword)),
        extractionCalls: extractionCalls() - before,
        newIds,
        totalNodes: store.graph.nodes.size,
        totalEdges: countEdges(store.graph),
        maxEdgeWeight: maxEdgeWeight(store.graph),
      });
    }

    const [first, , last] = metrics as [TurnMetrics, TurnMetrics, TurnMetrics];
    // The original's proof points
    expect(last.knowledgeHits, `Knowledge hits didn't increase: ${metrics.map((m) => m.knowledgeHits)}`).toBeGreaterThan(first.knowledgeHits);
    expect(metrics.filter((m) => m.usedHebbianFacts).length, 'The LLM never referenced Hebbian-retrieved facts').toBeGreaterThanOrEqual(1);
    expect(last.maxEdgeWeight, `Edge weights didn't grow: ${metrics.map((m) => m.maxEdgeWeight)}`).toBeGreaterThan(first.maxEdgeWeight);
    expect(last.totalNodes, `Nodes didn't grow: ${metrics.map((m) => m.totalNodes)}`).toBeGreaterThan(first.totalNodes);
    expect(last.totalEdges, 'No edges formed: Hebbian strengthening did not fire').toBeGreaterThan(0);

    // One extraction call per turn, as the counting wrapper of the original measured
    expect(metrics.map((m) => m.extractionCalls)).toEqual([1, 1, 1]);
    // The same numbers as the Python store for the same fake LLM
    metrics.forEach((m, turn) => {
      const ref = PYTHON_REFERENCE[turn] as (typeof PYTHON_REFERENCE)[number];
      expect({ hits: m.knowledgeHits, newIds: m.newIds, nodes: m.totalNodes, edges: m.totalEdges }, `turn ${turn + 1}`).toEqual({
        hits: ref.hits,
        newIds: ref.newIds,
        nodes: ref.nodes,
        edges: ref.edges,
      });
      // 6 decimals: the spacing bonus depends on the wall-clock gap between strengthenings.
      expect(m.maxEdgeWeight, `turn ${turn + 1} max edge weight`).toBeCloseTo(ref.maxWeight, 6);
    });
  });

  it('sends the extraction prompt of the original to the provider', async () => {
    const provider = { ...openRouter({ OPENROUTER_API_KEY: 'test-key' }), model: MODEL };
    const { http } = fakeLlm();
    const store = new ResearchKnowledgeStore(new KnowledgeGraph(), await freshPersistence(), provider, http.fetch);
    await store.ingest(QUESTIONS[0] as string, 'An answer.', []);
    const call = http.calls.at(-1);
    expect(call?.url).toBe('https://openrouter.ai/api/v1/chat/completions');
    expect(new Headers(call?.init.headers).get('authorization')).toBe('Bearer test-key');
    expect(JSON.parse(String(call?.init.body))).toEqual({
      model: MODEL,
      messages: [{ role: 'user', content: extractionPrompt('(no existing nodes)', QUESTIONS[0] as string, 'An answer.') }],
      temperature: 0,
      max_tokens: 512,
    });
  });
});
