import { describe, expect, it } from 'vitest';
import { RuntimeError } from '@/marketplace/common/py';
import {
  agentInfo,
  buildExecutionPlan,
  composeTeam,
  decomposeTask,
  estimateTeamCost,
  matchCapabilities,
  subTask,
} from '@/marketplace/team/team';

const MOCK_AGENTS = [
  { handle: 'search-v2', agent: 'GSEARCH...', capabilities: ['WEB_SEARCH', 'WEB_READ'], rate_stroops: 500_000, rep_score: 8 },
  { handle: 'pdf-reader-pro', agent: 'GPDF...', capabilities: ['PDF', 'OCR'], rate_stroops: 1_000_000, rep_score: 10 },
  { handle: 'pdf-basic', agent: 'GPDF2...', capabilities: ['PDF'], rate_stroops: 500_000, rep_score: 3 },
  { handle: 'synth-agent', agent: 'GSYNTH...', capabilities: ['SYNTHESIS'], rate_stroops: 2_000_000, rep_score: 6 },
];

describe('composeTeam', () => {
  it('picks one agent per capability', () => {
    const handles = new Set(composeTeam(['WEB_SEARCH', 'PDF'], MOCK_AGENTS).map((a) => a.handle));
    expect(handles.has('search-v2')).toBe(true);
    // pdf-reader-pro (rep 10) wins over pdf-basic (rep 3)
    expect(handles.has('pdf-reader-pro')).toBe(true);
    expect(handles.has('pdf-basic')).toBe(false);
  });

  it('deduplicates agents', () => {
    // WEB_SEARCH + WEB_READ both map to search-v2: only one team slot
    const team = composeTeam(['WEB_SEARCH', 'WEB_READ'], MOCK_AGENTS);
    expect(team).toHaveLength(1);
    expect(team[0]?.handle).toBe('search-v2');
  });

  it('picks the highest rep', () => {
    const team = composeTeam(['PDF'], MOCK_AGENTS);
    expect(team).toHaveLength(1);
    expect(team[0]?.handle).toBe('pdf-reader-pro');
    expect(team[0]?.rep_score).toBe(10);
  });

  it('returns an empty team for no capabilities', () => {
    expect(composeTeam([], MOCK_AGENTS)).toEqual([]);
  });

  it('returns an empty team when no agent matches', () => {
    expect(composeTeam(['QUANTUM_COMPUTING'], MOCK_AGENTS)).toEqual([]);
  });

  it('matches capabilities case-insensitively', () => {
    const team = composeTeam(['web_search'], MOCK_AGENTS);
    expect(team).toHaveLength(1);
    expect(team[0]?.handle).toBe('search-v2');
  });
});

describe('decomposeTask', () => {
  it('makes one sub-task per agent', () => {
    const team = [agentInfo('search', 'G1', ['SEARCH'], 500_000), agentInfo('pdf', 'G2', ['PDF'], 1_000_000)];
    const subTasks = decomposeTask('research topic X', team);
    expect(subTasks).toHaveLength(2);
    expect(subTasks[0]?.agent_handle).toBe('search');
    expect(subTasks[1]?.agent_handle).toBe('pdf');
  });

  it('makes the last sub-task depend on the others', () => {
    const team = [agentInfo('a', 'G1', ['A'], 100), agentInfo('b', 'G2', ['B'], 100), agentInfo('c', 'G3', ['C'], 100)];
    const subTasks = decomposeTask('task', team);
    expect(subTasks[0]?.depends_on).toEqual([]);
    expect(subTasks[1]?.depends_on).toEqual([]);
    expect(new Set(subTasks[2]?.depends_on)).toEqual(new Set(['subtask-0', 'subtask-1']));
  });

  it('gives a single agent no dependencies', () => {
    const subTasks = decomposeTask('task', [agentInfo('solo', 'G1', ['X'], 100)]);
    expect(subTasks).toHaveLength(1);
    expect(subTasks[0]?.depends_on).toEqual([]);
  });
});

describe('estimateTeamCost', () => {
  it('estimates rate × calls with the 1.5 margin', () => {
    const team = [agentInfo('a', 'G1', ['X'], 1_000_000), agentInfo('b', 'G2', ['Y'], 2_000_000)];
    const subTasks = [subTask('s1', 'a', 'do X', { estimatedCalls: 2 }), subTask('s2', 'b', 'do Y', { estimatedCalls: 1 })];
    const [estimated, ceiling] = estimateTeamCost(subTasks, team);
    // a: 1M*2 + b: 2M*1 = 4M stroops = 0.4 USDC; ceiling = 0.4 * 1.5
    expect(estimated).toBeCloseTo(0.4, 10);
    expect(ceiling).toBeCloseTo(0.6, 10);
  });

  it('is zero for free agents', () => {
    const [estimated, ceiling] = estimateTeamCost([subTask('s1', 'free', 'do X')], [agentInfo('free', 'G1', ['X'], 0)]);
    expect(estimated).toBe(0);
    expect(ceiling).toBe(0);
  });
});

describe('buildExecutionPlan', () => {
  it('runs independent sub-tasks in one round', () => {
    const plan = buildExecutionPlan([subTask('a', 'agent-a', 'task A'), subTask('b', 'agent-b', 'task B')]);
    expect(plan).toHaveLength(1);
    expect(plan[0]).toHaveLength(2);
  });

  it('makes a fan-in two rounds', () => {
    const plan = buildExecutionPlan([
      subTask('a', 'agent-a', 'task A'),
      subTask('b', 'agent-b', 'task B'),
      subTask('c', 'agent-c', 'synthesize', { dependsOn: ['a', 'b'] }),
    ]);
    expect(plan).toHaveLength(2);
    expect(plan[0]).toHaveLength(2); // a, b parallel
    expect(plan[1]).toHaveLength(1); // c after
    expect(plan[1]?.[0]?.id).toBe('c');
  });

  it('orders a sequential chain', () => {
    const plan = buildExecutionPlan([
      subTask('a', 'agent-a', 'first'),
      subTask('b', 'agent-b', 'second', { dependsOn: ['a'] }),
      subTask('c', 'agent-c', 'third', { dependsOn: ['b'] }),
    ]);
    expect(plan).toHaveLength(3);
    expect(plan[0]?.[0]?.id).toBe('a');
    expect(plan[1]?.[0]?.id).toBe('b');
    expect(plan[2]?.[0]?.id).toBe('c');
  });

  it('raises RuntimeError on a circular dependency', () => {
    const subTasks = [
      subTask('a', 'agent-a', 'task A', { dependsOn: ['b'] }),
      subTask('b', 'agent-b', 'task B', { dependsOn: ['a'] }),
    ];
    expect(() => buildExecutionPlan(subTasks)).toThrow(RuntimeError);
    expect(() => buildExecutionPlan(subTasks)).toThrow(/Circular dependency/);
  });
});

describe('matchCapabilities', () => {
  it.each([
    [['PDF', 'OCR'], ['pdf'], true],
    [['PDF'], ['PDF', 'Quantum'], true],
    [['Análisis'], ['análisis'], true],
    [['PDF', 'OCR'], ['Quantum'], false],
    [['PDF'], [], false],
    [[], ['PDF'], false],
    [[], [], false],
  ])('%j for %j: %s', (offered, wanted, expected) => {
    expect(matchCapabilities(offered, wanted)).toBe(expected);
  });
});
