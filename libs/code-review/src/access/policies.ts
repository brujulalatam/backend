import type { AccessPolicy } from '@brujula/http';
import { AdminGuard, ApprovedPersonGuard, PersonGuard } from '@/access/person.guard';
import { BotGuard } from '@/bot/bot.guard';

/** Anyone signed in with GitHub, also while they wait to be approved. */
export const PERSON: AccessPolicy = {
  description: 'Needs a GitHub session. People on the waitlist can call it too.',
  guards: [PersonGuard],
  security: 'githubSession',
  errors: ['github_session_required', 'not_configured'],
};

/** What spends the team's money, or shows somebody's repositories. */
export const APPROVED_PERSON: AccessPolicy = {
  description: 'Needs the GitHub session of a person an administrator approved.',
  guards: [PersonGuard, ApprovedPersonGuard],
  security: 'githubSession',
  errors: ['github_session_required', 'person_not_approved', 'person_blocked', 'not_configured'],
};

export const ADMIN: AccessPolicy = {
  description: 'Needs the GitHub session of an administrator (`CODE_REVIEW_ADMIN_IDS`).',
  guards: [PersonGuard, AdminGuard],
  security: 'githubSession',
  errors: ['github_session_required', 'admin_required', 'not_configured'],
};

export const BOT: AccessPolicy = {
  description: 'Only for the Lyzard bot, with the key it shares with the backend.',
  guards: [BotGuard],
  security: 'botKey',
  errors: ['bot_key_invalid', 'not_configured'],
};
