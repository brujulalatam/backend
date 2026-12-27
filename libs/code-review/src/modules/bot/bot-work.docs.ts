import { defineEndpoint } from '@brujula/http';
import { BOT } from '@/access/policies';
import { FixIdParams, FixWithReportSchema, ReportIdParams, SavedSchema, SaveFixBody, SaveReportBody } from '@/modules/bot/bot-work.schemas';
import { ReportSchema } from '@/modules/shared/schemas';

export const BOT_REPORTS = {
  path: 'bot/reports',
  title: 'Bot: reports and fixes',
  description: 'The reports and fixes the bot is writing. What says who asked for them, and when, never changes.',
};
export const BOT_FIXES = { ...BOT_REPORTS, path: 'bot/fixes' };

export const readBotReport = defineEndpoint({
  method: 'GET',
  path: '/:id',
  summary: 'Read a report',
  description: 'The report the job is about, as it was last saved.',
  access: BOT,
  params: ReportIdParams,
  answer: ReportSchema,
  message: 'The report',
  errors: ['report_not_found'],
  record: false,
});

export const saveBotReport = defineEndpoint({
  method: 'PUT',
  path: '/:id',
  summary: 'Save a report',
  description: 'Saves how far it is, or the finished report with the key of its record on Stellar. A finished report does not change again.',
  access: BOT,
  params: ReportIdParams,
  body: SaveReportBody,
  answer: SavedSchema,
  message: 'Report saved',
  errors: ['id_mismatch', 'report_not_found', 'report_finished', 'repository_mismatch'],
});

export const readBotFix = defineEndpoint({
  method: 'GET',
  path: '/:id',
  summary: 'Read a fix',
  description: 'The fix the job is about, with the report where its findings are.',
  access: BOT,
  params: FixIdParams,
  answer: FixWithReportSchema,
  message: 'The fix',
  errors: ['fix_not_found', 'report_not_found'],
  record: false,
});

export const saveBotFix = defineEndpoint({
  method: 'PUT',
  path: '/:id',
  summary: 'Save a fix',
  description: 'Saves how far it is, or what happened with each finding and the pull request. A finished fix does not change again.',
  access: BOT,
  params: FixIdParams,
  body: SaveFixBody,
  answer: SavedSchema,
  message: 'Fix saved',
  errors: ['id_mismatch', 'fix_not_found', 'fix_finished', 'repository_mismatch'],
});
