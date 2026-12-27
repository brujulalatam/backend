import { defineEndpoint, PageQuery } from '@brujula/http';
import { APPROVED_PERSON } from '@/access/policies';
import { FixesPage, FixParams, NewFixBody, NewReportBody, ReportsPage, ReportViewSchema } from '@/modules/reports/reports.schemas';
import { FixSchema, ReportParams, ReportSchema, RepositoryParams } from '@/modules/shared/schemas';

export const REPORTS = {
  path: 'repositories/:owner/:repo/reports',
  title: 'Reports',
  description: 'The review of a whole branch, recorded on Stellar, and the fixes asked for what it found.',
};

const CANNOT_READ = ['repository_not_found', 'github_unavailable'] as const;
const CANNOT_WORK = [...CANNOT_READ, 'repository_read_only', 'installation_not_approved'] as const;

export const listReports = defineEndpoint({
  method: 'GET',
  path: '/',
  summary: 'List the reports',
  description: 'The reports of the repository, newest first. The last 30 are kept.',
  access: APPROVED_PERSON,
  params: RepositoryParams,
  query: PageQuery,
  answer: ReportsPage,
  message: 'The reports',
  errors: CANNOT_READ,
});

export const createReport = defineEndpoint({
  method: 'POST',
  path: '/',
  summary: 'Ask for a report',
  description:
    'Lyzard reads the whole branch and writes a report. It takes minutes: ask for the report again until it is `done`. A repository has one at a time, so while one runs, that one is the answer.',
  access: APPROVED_PERSON,
  params: RepositoryParams,
  body: NewReportBody,
  answer: ReportSchema,
  success: 'accepted',
  message: 'Report queued',
  errors: [...CANNOT_WORK, 'branch_not_found'],
});

export const getReport = defineEndpoint({
  method: 'GET',
  path: '/:id',
  summary: 'See a report',
  description: 'The report, whether it still matches its record on Stellar, and the fixes that were asked for.',
  access: APPROVED_PERSON,
  params: ReportParams,
  answer: ReportViewSchema,
  message: 'The report',
  errors: [...CANNOT_READ, 'report_not_found'],
});

export const listFixes = defineEndpoint({
  method: 'GET',
  path: '/:id/fixes',
  summary: 'List the fixes of a report',
  description: 'What was asked to be fixed from this report, newest first, with what happened to each finding.',
  access: APPROVED_PERSON,
  params: ReportParams,
  query: PageQuery,
  answer: FixesPage,
  message: 'The fixes',
  errors: [...CANNOT_READ, 'report_not_found'],
});

export const createFix = defineEndpoint({
  method: 'POST',
  path: '/:id/fixes',
  summary: 'Ask to fix what a report found',
  description:
    'One finding, or all of them without `findingId`. Lyzard opens a pull request with the changes. When it left a finding to a person, `option` picks one of its proposals and `apply` commits the change it prepared. A finding that is already being fixed answers with that fix.',
  access: APPROVED_PERSON,
  params: ReportParams,
  body: NewFixBody,
  answer: FixSchema,
  success: 'accepted',
  message: 'Fix queued',
  errors: [...CANNOT_WORK, 'report_not_found', 'report_not_done', 'finding_not_found', 'nothing_to_fix', 'choice_unavailable'],
});

export const getFix = defineEndpoint({
  method: 'GET',
  path: '/:id/fixes/:fixId',
  summary: 'See a fix',
  description: 'Where it is, the pull request it opened and what it did with each finding.',
  access: APPROVED_PERSON,
  params: FixParams,
  answer: FixSchema,
  message: 'The fix',
  errors: [...CANNOT_READ, 'report_not_found', 'fix_not_found'],
});
