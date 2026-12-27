import { defineEndpoint, PUBLIC } from '@brujula/http';
import { PERSON } from '@/access/policies';
import { CallbackQuerySchema, ClosedSchema, GitHubSessionSchema, StartQuery, TicketBody } from '@/modules/github-sessions/github-sessions.schemas';

export const GITHUB_SESSIONS = {
  path: 'github-sessions',
  title: 'GitHub sessions',
  description: 'Signing in with GitHub: who a person is, what they may use and which repositories they see.',
};

/** Registered in the GitHub App, so it stays where it always was. */
export const GITHUB_CALLBACK = { ...GITHUB_SESSIONS, root: 'v1/code-review/auth/github' };

export const startGitHubSession = defineEndpoint({
  method: 'GET',
  path: '/start',
  summary: 'Go to GitHub to sign in',
  description:
    'Send the browser here. It goes on to GitHub, and GitHub brings it back to the dashboard with a one-time `ticket`, which `POST /github-sessions` turns into the session.',
  access: PUBLIC,
  limit: '20/minute',
  query: StartQuery,
  raw: { status: 302, contentType: 'text/plain', description: 'To GitHub.' },
  message: 'To GitHub',
  errors: ['not_configured'],
});

export const finishGitHubSession = defineEndpoint({
  method: 'GET',
  path: '/callback',
  summary: 'Come back from GitHub',
  description:
    'Only GitHub sends browsers here. It ends in `/code-review/auth/complete` of the dashboard with the ticket, or in `/code-review?notice=sign-in-failed`.',
  access: PUBLIC,
  limit: '20/minute',
  query: CallbackQuerySchema,
  raw: { status: 303, contentType: 'text/plain', description: 'Back to the dashboard.' },
  message: 'Back to the dashboard',
  errors: ['not_configured'],
});

export const createGitHubSession = defineEndpoint({
  method: 'POST',
  path: '/',
  summary: 'Open the session with the ticket',
  description:
    'The server of the dashboard sends the ticket with the nonce of its own cookie, once and within a minute. A ticket that comes with the nonce of another browser is thrown away.',
  access: PUBLIC,
  limit: '30/minute',
  body: TicketBody,
  answer: GitHubSessionSchema,
  success: 'created',
  message: 'Signed in',
  errors: ['ticket_invalid', 'ticket_expired', 'not_configured'],
});

export const closeGitHubSession = defineEndpoint({
  method: 'DELETE',
  path: '/current',
  summary: 'Sign out',
  description: 'Ends the session of this token. The permission given on GitHub stays, and is taken away there.',
  access: PERSON,
  answer: ClosedSchema,
  message: 'Signed out',
});
