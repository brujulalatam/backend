import { doc, identifier, isoTime } from '@brujula/http';
import { z } from 'zod';
import { REPORT_ID } from '@/reports/report';
import type { AccessPerson, AnchorInfo, ProjectReport, PullStatus, ReportFix, WebRepo, WebUser } from '@/types';

/** What several resources of the code review answer with. The interfaces are in `types.ts`. */

export const owner = identifier(/^[A-Za-z0-9-]{1,39}$/, 'The account or organization on GitHub.', 'acme');
export const repositoryName = identifier(/^[A-Za-z0-9._-]{1,100}$/, 'The name of the repository.', 'app');
export const RepositoryParams = z.object({ owner, repo: repositoryName });
export const reportId = identifier(REPORT_ID, 'The id of the report.', '20261221000000000-abcdef');
export const fixId = identifier(REPORT_ID, 'The id of the fix.', '20261221000500000-123456');
export const ReportParams = RepositoryParams.extend({ id: reportId });

const count = (description: string, example: number) => doc(z.number().int(), description, example);
const LANGUAGE = z.enum(['en', 'es']);
export const language = doc(LANGUAGE, 'The language of the written result.', 'es');
const severity = doc(z.enum(['critical', 'major', 'minor', 'nit']), 'How serious it is.', 'major');

export const UserSchema = z
  .object({
    id: count('The numeric id on GitHub, which never changes.', 583231),
    login: doc(z.string(), 'The user name on GitHub.', 'ana'),
    name: doc(z.string().nullable(), 'The name on the GitHub profile, if there is one.', 'Ana Pérez'),
    avatarUrl: doc(z.string(), 'The picture on GitHub.', 'https://avatars.githubusercontent.com/u/583231'),
  })
  .meta({ id: 'GitHubUser' }) satisfies z.ZodType<WebUser>;

export const accessStatus = doc(z.enum(['pending', 'approved', 'blocked']), '`pending` is on the waitlist; `blocked` was refused or lost access.', 'approved');

export const PersonSchema = z
  .object({
    user: UserSchema,
    status: accessStatus,
    requestedAt: isoTime('When they asked for access.'),
    decidedAt: isoTime('When an administrator decided.').nullable(),
    decidedBy: doc(z.string().nullable(), 'The administrator who decided.', 'emanuel'),
    installations: doc(z.array(z.string()), 'The accounts and organizations where they installed Lyzard.', ['acme']),
  })
  .meta({ id: 'Person' }) satisfies z.ZodType<AccessPerson>;

export const RepositorySchema = z
  .object({
    installationId: count('The installation of Lyzard that sees it.', 42),
    owner: doc(z.string(), 'The account it belongs to.', 'acme'),
    name: doc(z.string(), 'Its name.', 'app'),
    private: doc(z.boolean(), 'Whether it is private.'),
    archived: doc(z.boolean(), 'Whether it is archived.'),
    description: doc(z.string().nullable(), 'What GitHub says it is.', 'The web app'),
    defaultBranch: doc(z.string(), 'Its main branch.', 'main'),
    canWrite: doc(z.boolean(), 'Whether the person can push to it: needed to ask for work on it.'),
    htmlUrl: doc(z.string(), 'Its page on GitHub.', 'https://github.com/acme/app'),
  })
  .meta({ id: 'Repository' }) satisfies z.ZodType<WebRepo>;

export const AnchorSchema = z
  .object({
    network: doc(z.string(), 'The Stellar network.', 'testnet'),
    seq: count('The position in the record of this subject.', 3),
    txHash: doc(z.string().nullable(), 'The transaction that recorded it.', 'a3f1…').optional(),
    txUrl: doc(z.string().nullable(), 'The transaction in an explorer.', 'https://stellar.expert/explorer/testnet/tx/a3f1'),
    contractId: doc(z.string().nullable(), 'The contract that keeps the record.', 'CC44…L3RN').optional(),
    contractUrl: doc(z.string().nullable(), 'The contract in an explorer.', 'https://stellar.expert/explorer/testnet/contract/CC44').optional(),
  })
  .meta({ id: 'StellarRecord', description: 'Where it is recorded on Stellar.' }) satisfies z.ZodType<AnchorInfo>;

export const PullStatusSchema = z
  .looseObject({
    owner: doc(z.string().min(1).max(100), 'The account of the repository.', 'acme'),
    repo: doc(z.string().min(1).max(100), 'The repository.', 'app'),
    number: doc(z.number().int().positive(), 'The number of the pull request.', 7),
    headSha: doc(z.string().nullable(), 'The last commit Lyzard saw.', '9f8e7d6'),
    review: doc(
      z
        .looseObject({
          sha: doc(z.string(), 'The reviewed commit.', '9f8e7d6'),
          at: isoTime('When it was reviewed.'),
          verdict: doc(z.enum(['approve', 'comment', 'request_changes']), 'What the review concluded.', 'approve'),
          error: doc(z.string().nullable(), 'Why it could not be reviewed.', null),
        })
        .nullable(),
      'The last review, or null.',
    ),
    openFindings: doc(
      z.object({
        critical: count('Critical findings.', 0).min(0),
        major: count('Major findings.', 1).min(0),
        minor: count('Minor findings.', 2).min(0),
        nit: count('Details.', 0).min(0),
      }),
      'The findings still open, by how serious they are.',
    ),
    reviewingSha: doc(z.string().nullable(), 'The commit under review right now.', null),
    paused: doc(z.boolean(), 'Whether Lyzard was told to stop on this pull request.'),
    ciFailures: count('Failed checks it is looking at.', 0),
    commentId: doc(z.number().int().nullable(), 'The comment where Lyzard writes on GitHub.', 123456),
    commentUrl: doc(z.string().nullable(), 'The address of that comment.', 'https://github.com/acme/app/pull/7#issuecomment-123456'),
    anchor: AnchorSchema.nullable(),
    updatedAt: isoTime('When Lyzard last said something.'),
  })
  .meta({ id: 'PullRequestStatus', description: "What Lyzard's comment on the pull request says." }) satisfies z.ZodType<PullStatus>;

export const PullSchema = z
  .object({
    number: count('Its number.', 7),
    title: doc(z.string(), 'Its title.', 'Fix the login'),
    author: doc(z.string(), 'Who opened it.', 'ana'),
    headRef: doc(z.string(), 'The branch it comes from.', 'fix/login'),
    draft: doc(z.boolean(), 'Whether it is a draft.'),
    updatedAt: isoTime('When it last changed.'),
    htmlUrl: doc(z.string(), 'Its page on GitHub.', 'https://github.com/acme/app/pull/7'),
    lyzard: PullStatusSchema.nullable(),
  })
  .meta({ id: 'PullRequest', description: 'An open pull request, and what Lyzard said about it (null when nothing yet).' });

const FindingSchema = z
  .looseObject({
    id: doc(z.string(), 'Its id inside the report.', 'f1'),
    path: doc(z.string(), 'The file.', 'src/app.ts'),
    startLine: count('The first line.', 3),
    endLine: count('The last line.', 4),
    severity,
    category: doc(z.string(), 'What kind of problem it is.', 'security'),
    title: doc(z.string(), 'One line that says it.', 'The token is logged'),
    explanation: doc(z.string(), 'Why it is a problem. Markdown.', 'Anybody who reads the log can use it.'),
    recommendation: doc(z.string(), 'What to do about it. Markdown.', 'Log only its last four characters.'),
  })
  .meta({ id: 'Finding' });

const UsageSchema = z
  .looseObject({
    model: doc(z.string(), 'What wrote it.', 'lyzard-large'),
    inputTokens: count('Tokens read.', 120000),
    outputTokens: count('Tokens written.', 5200),
    cacheReadTokens: count('Tokens read from the cache.', 80000),
    costUsd: doc(z.number(), 'What it cost, in dollars.', 0.42),
  })
  .meta({ id: 'Usage', description: 'What it took to write it.' });

const workStatus = doc(z.enum(['queued', 'running', 'done', 'failed']), 'Where the work is.', 'done');

export const ReportSchema = z
  .looseObject({
    id: reportId,
    owner: doc(z.string().min(1).max(100), 'The account of the repository.', 'acme'),
    repo: doc(z.string().min(1).max(100), 'The repository.', 'app'),
    branch: doc(z.string().min(1).max(300), 'The branch it read.', 'main'),
    sha: doc(z.string().nullable(), 'The commit it read; null until it starts.', '9f8e7d6c5b4a'),
    requestedBy: doc(z.string(), 'Who asked for it.', 'ana'),
    language,
    status: workStatus,
    progress: doc(
      z
        .looseObject({ step: doc(z.string(), 'What it is doing.', 'reading'), part: count('The part it is on.', 2), parts: count('How many parts.', 5) })
        .nullable(),
      'How far it is, only while it runs.',
    ),
    createdAt: isoTime('When it was asked for.'),
    finishedAt: isoTime('When it finished.').nullable(),
    error: doc(z.string().nullable(), 'Why it failed.', null),
    coverage: doc(
      z
        .looseObject({
          filesRead: count('Files read.', 118),
          filesTotal: count('Files in the branch.', 120),
          charsRead: count('Characters read.', 640000),
          charsTotal: count('Characters in the branch.', 655000),
        })
        .nullable(),
      'How much of the code it read.',
    ),
    result: doc(
      z
        .looseObject({
          summary: doc(z.string(), 'The report in a few sentences. Markdown.', 'A small API with a clear structure.'),
          architecture: doc(z.string(), 'How the project is built. Markdown.', 'Three modules over one database.'),
          strengths: doc(z.array(z.string()), 'What it does well.', ['Good tests']),
          risk: doc(z.enum(['low', 'medium', 'high']), 'The risk of the project as it is.', 'medium'),
          findings: doc(z.array(FindingSchema), 'Each problem.'),
          recommendations: doc(z.array(z.string()), 'What to do next, in order.', ['Rotate the token']),
        })
        .nullable(),
      'What it found, once it is done.',
    ),
    usage: UsageSchema.nullable(),
    anchor: AnchorSchema.nullable(),
  })
  .meta({ id: 'Report', description: 'The review of a whole branch.' }) satisfies z.ZodType<ProjectReport>;

const EditSchema = z.object({
  path: doc(z.string().min(1).max(500), 'The file.', 'Dockerfile'),
  find: doc(z.string().max(30_000), 'The text to replace; empty creates the file.', 'FROM node:22'),
  replace: doc(z.string().max(30_000), 'What goes in its place.', 'FROM node:24'),
});
const DIFF = '--- a/Dockerfile\n+++ b/Dockerfile\n@@ -1 +1 @@\n-FROM node:22\n+FROM node:24\n';
const PreparedChangeSchema = z
  .object({
    diff: doc(z.string().min(1).max(20_000), 'What would change, to read before applying it.', DIFF),
    edits: doc(
      z
        .array(EditSchema)
        .min(1)
        .max(20)
        .refine((edits) => edits.reduce((total, edit) => total + edit.find.length + edit.replace.length, 0) <= 60_000, 'the edits are too large'),
      'The same change as search and replace.',
    ),
  })
  .meta({ id: 'PreparedChange', description: 'A change that is ready and waits for a person to apply it.' });

const OptionSchema = z.object({
  title: doc(z.string().min(1).max(200), 'The option in a few words.', 'Pin by digest'),
  detail: doc(z.string().max(800), 'What it does and what it costs. Markdown.', 'Exact, but it is updated by hand.'),
});

const OutcomeSchema = z
  .object({
    findingId: doc(z.string().min(1).max(100), 'The finding.', 'f1'),
    status: doc(z.enum(['fixed', 'human', 'not-a-problem', 'failed']), '`human` was left for a person to decide.', 'fixed'),
    note: doc(z.string().max(2000), 'What changed, or why not.', 'The token is no longer logged.'),
    options: doc(z.array(OptionSchema).min(1).max(3), 'Ways to resolve it, to pick one.').optional(),
    change: PreparedChangeSchema.optional(),
  })
  .meta({ id: 'FixOutcome' });

const ChoiceSchema = z
  .discriminatedUnion('kind', [
    z.object({
      kind: doc(z.literal('option'), 'An option to carry out.'),
      number: count('Which one.', 1),
      title: doc(z.string(), 'Its title.', 'Pin by digest'),
      detail: doc(z.string(), 'Its detail.', 'Exact, but it is updated by hand.'),
    }),
    z.object({
      kind: doc(z.literal('apply'), 'A prepared change to commit as it is.'),
      fromFix: doc(z.string(), 'The fix that prepared it.', '20261221000500000-123456'),
      diff: doc(z.string(), 'What was read before applying it.', DIFF),
      edits: doc(z.array(EditSchema), 'What is committed.'),
    }),
  ])
  .meta({ id: 'FixChoice', description: 'What the person picked for the finding.' });

export const FixSchema = z
  .looseObject({
    id: fixId,
    reportId,
    owner: doc(z.string().min(1).max(100), 'The account of the repository.', 'acme'),
    repo: doc(z.string().min(1).max(100), 'The repository.', 'app'),
    scope: doc(z.enum(['finding', 'all']), 'One finding, or every one nothing covered yet.', 'finding'),
    findingIds: doc(z.array(z.string()), 'The findings it works on.', ['f1']),
    status: workStatus,
    requestedBy: doc(z.string(), 'Who asked for it.', 'ana'),
    language,
    createdAt: isoTime('When it was asked for.'),
    finishedAt: isoTime('When it finished.').nullable(),
    error: doc(z.string().nullable(), 'Why it failed.', null),
    progress: doc(z.looseObject({ part: count('The part it is on.', 1), parts: count('How many parts.', 3) }).nullable(), 'How far it is, only in big fixes.'),
    pull: doc(
      z
        .object({
          number: doc(z.number().int().min(1), 'Its number.', 12),
          url: doc(z.url().max(500), 'Its page.', 'https://github.com/acme/app/pull/12'),
          branch: doc(z.string().min(1).max(255), 'Its branch.', 'lyzard/fix-f1'),
        })
        .nullable()
        .default(null),
      'The pull request with the changes; null until it is open.',
    ),
    outcomes: doc(z.array(OutcomeSchema).max(1000).default([]), 'What happened with each finding.'),
    usage: UsageSchema.nullable(),
    choice: ChoiceSchema.nullable().optional(),
  })
  .meta({ id: 'Fix', description: 'A request to fix findings: it ends in a pull request.' });
export type FixAnswer = z.output<typeof FixSchema> & ReportFix;
