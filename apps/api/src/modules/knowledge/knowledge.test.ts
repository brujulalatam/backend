import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { KnowledgeService, storeOutput } from '@/marketplace/hebbian/knowledge-store';
import { createApi, type Harness } from '@test/support/app';

describe('knowledge', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createApi();
  });
  afterAll(() => h.close());

  it('starts empty', async () => {
    expect((await h.call('GET /knowledge')).data).toEqual({ nodes: 0, edges: 0, agent_findings: [], extracted_facts: [], personality: null });
    expect((await h.call('GET /knowledge/graph')).data).toEqual({ nodes: [], edges: [] });
  });

  it('shows what the agents wrote', async () => {
    const memory = await h.app.get(KnowledgeService).load();
    await storeOutput(memory, 'Compare three wallets', 'research-agent', 'Freighter is open source and has the lowest fees of the three.', ['research']);
    const { data } = await h.call('GET /knowledge');
    expect(data.nodes).toBeGreaterThan(0);
    expect(data.agent_findings[0].source).toBe('agent:research-agent');
    expect((await h.call('GET /knowledge/graph')).data.nodes).toContainEqual(expect.objectContaining({ agent_source: 'research-agent' }));
  });

  it('says why it is not written by hand', async () => {
    expect(await h.call('POST /knowledge', { body: {} })).toMatchObject({ status: 405, code: 'action_unavailable' });
    expect((await h.call('DELETE /knowledge')).headers.get('allow')).toBe('GET');
  });
});
