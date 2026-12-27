import { doc, text } from '@brujula/http';
import { z } from 'zod';
import type { ContextFile, Plan, PlanInput, PlanResult, RevisionInput, SkippedFile } from '@/modules/plans/plans.interfaces';

const strings = (description: string, example: string) => doc(z.array(z.string()), description, [example]);

const ContextFileSchema = z.strictObject({
  name: text('Its name.', 'notes.md', 300),
  content: doc(z.string().max(1_000_000), 'Its text.', '# Notes\nThe shop opens at nine…'),
}) satisfies z.ZodType<ContextFile>;

const contextFiles = doc(z.array(ContextFileSchema).max(200).default([]), 'Files that explain the project. The ones that do not fit are left out, and the answer says which.', [
  { name: 'notes.md', content: '# Notes…' },
]);

export const PlanBody = z.strictObject({
  brief: doc(z.string().trim().min(12).max(20_000), 'The idea, in your own words and in your language: the plan comes back in the same one.', 'An app for the neighbours of a district to lend each other tools'),
  context_files: contextFiles,
}) satisfies z.ZodType<PlanInput>;

export const PlanSchema = z
  .looseObject({
    version: doc(z.number().int(), '1 for the first; a revision is the next one.', 1),
    objective: doc(z.string(), 'What the project achieves.', 'Neighbours borrow tools instead of buying them'),
    scope: doc(
      z.looseObject({
        included: strings('What it covers.', 'Lending between neighbours'),
        excluded: strings('What somebody could expect and it does not cover.', 'Selling tools'),
      }),
      'What is in and what is out.',
    ),
    milestones: doc(
      z.array(
        z.looseObject({
          name: doc(z.string(), 'A short name.', 'First loan'),
          outcome: doc(z.string(), 'What a person could see that proves it happened.', 'Two neighbours complete a loan'),
        }),
      ),
      'The steps that can be checked.',
    ),
    tasks: doc(
      z.array(
        z.looseObject({
          id: doc(z.string(), 'Its id in this plan.', 't1'),
          title: doc(z.string(), 'What to do.', 'Design the loan screen'),
          milestone: doc(z.string(), 'The milestone it belongs to.', 'First loan'),
          dependsOn: strings('The tasks that have to be done first.', 't0'),
        }),
      ),
      'What has to be done.',
    ),
    risks: doc(
      z.array(
        z.looseObject({
          statement: doc(z.string(), 'What could go wrong.', 'Nobody returns the tools'),
          mitigation: doc(z.string(), 'What to do about it.', 'Ask for a deposit'),
        }),
      ),
      'What could go wrong.',
    ),
    openQuestions: strings('What the planner could not decide on its own.', 'Who answers for a broken tool?'),
    doneCriteria: strings('How to know the project is finished.', 'Ten loans in a month'),
    status: doc(z.string(), '`draft` until somebody approves it.', 'draft'),
    revisionOf: doc(
      z.looseObject({
        version: doc(z.number().int(), 'The version it replaces.', 1),
        feedback: doc(z.string(), 'What was said about it.', 'Leave payments out'),
      }),
      'Why this version exists. Not there in the first one.',
    ).optional(),
  })
  .meta({ id: 'Plan' }) satisfies z.ZodType<Plan>;

export const RevisionBody = z.strictObject({
  plan: doc(
    z.looseObject({ objective: text('What the project achieves.', 'Neighbours borrow tools instead of buying them', 20_000) }),
    'The plan to change, whole, as it came.',
  ),
  feedback: text('What to change and why, in your own words.', 'Leave payments out of the first version', 20_000),
  context_files: contextFiles,
}) satisfies z.ZodType<RevisionInput>;

export const PlanResultSchema = z
  .object({
    plan: PlanSchema,
    skipped_files: doc(
      z.array(
        z.looseObject({
          name: doc(z.string(), 'The file.', 'video.mp4'),
          reason: doc(z.string(), 'Why it was not used.', 'content is not text'),
        }),
      ),
      'The files that were not used.',
    ),
  })
  .meta({ id: 'PlanResult' }) satisfies z.ZodType<PlanResult & { skipped_files: SkippedFile[] }>;
