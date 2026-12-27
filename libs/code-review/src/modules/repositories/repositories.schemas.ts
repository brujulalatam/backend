import { doc, pageQuery, pageSchema } from '@brujula/http';
import { z } from 'zod';
import { PullSchema, ReportSchema, RepositoryParams, RepositorySchema } from '@/modules/shared/schemas';

/** GitHub gives a person's repositories all at once, so a page can bring them all too. */
export const RepositoriesQuery = pageQuery(500, 100);

export const RepositoriesPageSchema = pageSchema(RepositorySchema)
  .extend({
    appSlug: doc(z.string(), 'The name of the GitHub App.', 'lyzard'),
    installUrl: doc(z.string(), 'Where to install Lyzard on more repositories.', 'https://github.com/apps/lyzard/installations/new'),
  })
  .meta({ id: 'RepositoriesPage' });

export const RepositoryViewSchema = z
  .object({
    repo: RepositorySchema,
    branches: doc(z.array(z.string()), 'Its branches, the main one first.', ['main', 'develop']),
    pulls: doc(z.array(PullSchema), 'Its open pull requests, the last to change first.'),
    reports: doc(z.array(ReportSchema), 'Its reports, newest first: up to 30.'),
    maxContextChars: doc(z.number().int(), 'How many characters a report reads at most, unless `.lyzard.yml` says otherwise.', 1_200_000),
  })
  .meta({ id: 'RepositoryView' });

export const PullParams = RepositoryParams.extend({
  number: doc(z.string().regex(/^[1-9]\d{0,8}$/).transform(Number), 'The number of the pull request.', '7'),
});

export const QueuedReviewSchema = z.object({
  owner: doc(z.string(), 'The account of the repository.', 'acme'),
  repo: doc(z.string(), 'The repository.', 'app'),
  number: doc(z.number().int(), 'The pull request.', 7),
  status: doc(z.literal('queued'), 'It waits for its turn.'),
});
