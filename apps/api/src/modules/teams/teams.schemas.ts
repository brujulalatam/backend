import { doc, unixTime } from '@brujula/http';
import { z } from 'zod';
import { SettlementSchema, settlementStatus } from '@/modules/hires/hires.schemas';
import { address, task, taskId, usdc } from '@/modules/shared/fields';
import type { Team, TeamSettlement } from '@/modules/teams/teams.interfaces';

export const TeamParams = z.object({ task_id: taskId });

export const TeamBody = z.strictObject({
  task: task(),
  capabilities: doc(z.array(z.string().trim().min(1).max(64)).min(1).max(100), 'What the job needs. The best agent for each one joins the team.', ['research', 'summaries']),
});

export const TeamSchema = z
  .object({
    task_id: taskId,
    task: doc(z.string(), 'What was asked.', 'Compare the fees of three Stellar wallets and write a report'),
    status: doc(z.string(), '`pending`, `running`, `complete` or `failed`.', 'complete'),
    members: doc(
      z.array(
        z.object({
          agent: doc(z.string(), 'The agent.', 'research-agent'),
          account: address('Its account.'),
          capabilities: doc(z.array(z.string()), 'What it brings.', ['research']),
        }),
      ),
      'Who is in the team.',
    ),
    steps: doc(
      z.array(
        z.object({
          id: doc(z.string(), 'Its id in this job.', 'subtask-0'),
          agent: doc(z.string(), 'Who does it.', 'research-agent'),
          action: doc(z.string(), 'What it was told.', 'Research: compare the fees of three Stellar wallets'),
          depends_on: doc(z.array(z.string()), 'The steps that have to end first.', ['subtask-0']),
          output: doc(z.string().nullable(), 'What the agent wrote, as markdown.', '## Fees…'),
        }),
      ),
      'How the job was divided.',
    ),
    rounds: doc(z.array(z.array(z.string())), 'The steps by turns.', [['subtask-0'], ['subtask-1']]),
    output: doc(z.string().nullable(), 'Everything they wrote, together, as markdown. Null until they finish.', '## research-agent…'),
    estimated_cost_usdc: usdc('What it should cost.', '0.15'),
    budget_ceiling_usdc: usdc('The most it can cost.', '0.225'),
    deadline_unix: unixTime('When the client can have the money back.'),
    settlement_status: settlementStatus,
  })
  .meta({ id: 'Team' }) satisfies z.ZodType<Team>;

export const TeamSettlementSchema = TeamSchema.extend({
  settlement: doc(
    SettlementSchema.extend({
      shares: doc(z.array(z.object({ account: address('Who was paid.'), amount_usdc: usdc('How much.', '0.0500000') })), 'What each one got.'),
    }),
    'The payment made just now, or null.',
  ).nullable(),
}).meta({ id: 'TeamSettlement' }) satisfies z.ZodType<TeamSettlement>;
