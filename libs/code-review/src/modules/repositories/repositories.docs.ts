import { defineEndpoint } from '@brujula/http';
import { APPROVED_PERSON } from '@/access/policies';
import {
  PullParams,
  QueuedReviewSchema,
  RepositoriesPageSchema,
  RepositoriesQuery,
  RepositoryViewSchema,
} from '@/modules/repositories/repositories.schemas';
import { RepositoryParams } from '@/modules/shared/schemas';

export const REPOSITORIES = {
  path: 'repositories',
  title: 'Repositories',
  description: 'The repositories a person sees on GitHub where Lyzard is installed. Nobody reaches one that their own GitHub account cannot see.',
};

export const listRepositories = defineEndpoint({
  method: 'GET',
  path: '/',
  summary: 'List the repositories',
  description: 'The repositories of the person with Lyzard installed, and where to install it on more of them.',
  access: APPROVED_PERSON,
  query: RepositoriesQuery,
  answer: RepositoriesPageSchema,
  message: 'The repositories',
  errors: ['github_unavailable'],
});

export const getRepository = defineEndpoint({
  method: 'GET',
  path: '/:owner/:repo',
  summary: 'See a repository',
  description: 'What its page shows: branches, open pull requests with what Lyzard said about each one, and the last reports.',
  access: APPROVED_PERSON,
  params: RepositoryParams,
  answer: RepositoryViewSchema,
  message: 'The repository',
  errors: ['repository_not_found', 'github_unavailable'],
});

export const requestReview = defineEndpoint({
  method: 'POST',
  path: '/:owner/:repo/pulls/:number/reviews',
  summary: 'Ask for a review of a pull request',
  description: 'Lyzard reviews it again and answers on the pull request itself, on GitHub. Asking twice queues it once.',
  access: APPROVED_PERSON,
  params: PullParams,
  answer: QueuedReviewSchema,
  success: 'accepted',
  message: 'Review queued',
  errors: ['repository_not_found', 'repository_read_only', 'installation_not_approved', 'github_unavailable'],
});
