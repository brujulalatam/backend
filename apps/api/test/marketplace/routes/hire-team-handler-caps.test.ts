import { Keypair } from '@stellar/stellar-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Orchestrator } from '@/marketplace/stellar/orchestrator';
import * as team from '@/marketplace/team/team';
import { agentInfo, buildExecutionPlan, composeTeam, decomposeTask, estimateTeamCost } from '@/marketplace/team/team';
import { createMarketplaceApp, type Harness, postJson } from '@test/marketplace/support/app';

/**
 * Port of agent/tests/test_hire_team_handler_caps.py: the hire-team handler
 * (team.controller.ts) enforces the same caps as the estimator, because the
 * x402 gate only checks the payment signature, not the body. The Python
 * tests called the handler directly to skip the gate; here x402 is turned
 * off so the request reaches the handler without a payment (the limiter is
 * reset per app). `patch.object(srv, "compose_team", ...)` becomes a module
 * mock whose functions default to the real ones.
 */
vi.mock('@/marketplace/team/team', async (importOriginal) => {
  const actual = await importOriginal<typeof team>();
  return {
    ...actual,
    composeTeam: vi.fn(actual.composeTeam),
    decomposeTask: vi.fn(actual.decomposeTask),
    estimateTeamCost: vi.fn(actual.estimateTeamCost),
    buildExecutionPlan: vi.fn(actual.buildExecutionPlan),
  };
});

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
  vi.mocked(composeTeam).mockReset();
  vi.mocked(decomposeTask).mockReset();
  vi.mocked(estimateTeamCost).mockReset();
  vi.mocked(buildExecutionPlan).mockReset();
});

/** The Python `FakeAgent`: handle, public key "G" + handle, no capabilities, rate 100. */
function fakeAgent(handle: string) {
  return agentInfo(handle, `G${handle}`, [], 100);
}

async function gateOff(): Promise<Harness> {
  const harness = await createMarketplaceApp({ env: { X402_ENABLED: 'false' } });
  harness.mockRegistry([]); // patch.object(srv, "list_active_full", return_value=[])
  return harness;
}

describe('capabilities cap in the handler', () => {
  it('rejects oversized capabilities with 413', async () => {
    h = await gateOff();
    const resp = await h.request(
      '/api/hire-team',
      postJson({ task: 'x', capabilities: Array.from({ length: 11 }, (_, i) => `cap-${i}`), budget_xlm: 1000.0 }, { authorization: `Bearer ${h.bearer(Keypair.random().publicKey())}` }),
    );
    expect(resp.status).toBe(413);
    const body = (await resp.json()) as { detail: string };
    expect(body.detail.toLowerCase()).toContain('too many capabilities');
  });

  it('accepts exactly MAX_TEAM_CAPABILITIES (10)', async () => {
    h = await gateOff();
    vi.mocked(composeTeam).mockReturnValueOnce([fakeAgent('a')]);
    vi.mocked(decomposeTask).mockReturnValueOnce([]);
    vi.mocked(estimateTeamCost).mockReturnValueOnce([0.3, 0.45]);
    vi.mocked(buildExecutionPlan).mockReturnValueOnce([]);
    vi.spyOn(h.app.get(Orchestrator), 'keypair').mockReturnValue(null); // _load_orchestrator_kp → None
    const resp = await h.request(
      '/api/hire-team',
      postJson({ task: 'x', capabilities: Array.from({ length: 10 }, (_, i) => `cap-${i}`), budget_xlm: 10.0 }, { authorization: `Bearer ${h.bearer(Keypair.random().publicKey())}` }),
    );
    // The Python test only required "not a 413 from the cap check" (its FakeAgent
    // had no rep_score, so building the response could raise downstream).
    expect(resp.status).not.toBe(413);
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as Record<string, unknown>;
    expect('task_id' in body || 'team' in body).toBe(true);
  });
});

describe('team size cap in the handler', () => {
  it('answers 413 when compose_team returns 11 agents', async () => {
    h = await gateOff();
    vi.mocked(composeTeam).mockReturnValueOnce(Array.from({ length: 11 }, (_, i) => fakeAgent(`a${i}`)));
    const resp = await h.request('/api/hire-team', postJson({ task: 'x', capabilities: ['cap-1', 'cap-2'], budget_xlm: 10.0 }, { authorization: `Bearer ${h.bearer(Keypair.random().publicKey())}` }));
    expect(resp.status).toBe(413);
    const body = (await resp.json()) as { detail: string };
    expect(body.detail.toLowerCase()).toContain('team too large');
  });
});

describe('status code', () => {
  // FastAPI's @app.post("/api/hire-team") answers 200 (api/server.py:2701-2840), not Nest's 201.
  it('a successful hire-team answers 200, as FastAPI did', async () => {
    h = await gateOff();
    vi.mocked(composeTeam).mockReturnValueOnce([fakeAgent('a')]);
    vi.spyOn(h.app.get(Orchestrator), 'keypair').mockReturnValue(null);
    const resp = await h.request('/api/hire-team', postJson({ task: 'x', capabilities: ['cap-0'], budget_xlm: 10.0 }, { authorization: `Bearer ${h.bearer(Keypair.random().publicKey())}` }));
    expect(resp.status).toBe(200);
  });
});
