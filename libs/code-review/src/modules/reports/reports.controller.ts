import { Headers } from '@nestjs/common';
import { ApiEndpoint, ApiResource, Input, type InputOf, UnavailableActions } from '@brujula/http';
import type { Person } from '@/access/access.service';
import { CurrentPerson } from '@/access/person.guard';
import { createFix, createReport, getFix, getReport, listFixes, listReports, REPORTS } from '@/modules/reports/reports.docs';
import { ReportsService } from '@/modules/reports/reports.service';
import type { FixPick, FixRequest } from '@/reports/fixes.store';
import type { Language } from '@/types';

/** Spanish when the browser asked for it first, else English. */
export function languageOf(header: string | undefined): Language {
  return /^\s*es\b/i.test(header ?? '') ? 'es' : 'en';
}

export function fixRequest({ findingId, option, apply, fromFix }: InputOf<typeof createFix>['body']): FixRequest {
  if (!findingId) return { scope: 'all' };
  if (!fromFix) return { scope: 'finding', findingId };
  const pick: FixPick = option === undefined ? { apply: apply ?? true, fromFix } : { option, fromFix };
  return { scope: 'finding', findingId, pick };
}

@UnavailableActions({
  update: 'A report is not edited: what it says is recorded on Stellar.',
  remove: 'Reports are not deleted by hand: the last 30 of each repository are kept.',
})
@ApiResource(REPORTS)
export class ReportsController {
  constructor(private readonly reports: ReportsService) {}

  @ApiEndpoint(listReports)
  list(@CurrentPerson() { session }: Person, @Input() { params, query }: InputOf<typeof listReports>) {
    return this.reports.list(session, params.owner, params.repo, query);
  }

  @ApiEndpoint(createReport)
  create(@CurrentPerson() { session }: Person, @Input() { params, body }: InputOf<typeof createReport>, @Headers('accept-language') header?: string) {
    return this.reports.create(session, params.owner, params.repo, { branch: body.branch, language: body.language ?? languageOf(header) });
  }

  @ApiEndpoint(getReport)
  get(@CurrentPerson() { session }: Person, @Input() { params }: InputOf<typeof getReport>) {
    return this.reports.get(session, params.owner, params.repo, params.id);
  }

  @ApiEndpoint(listFixes)
  listFixes(@CurrentPerson() { session }: Person, @Input() { params, query }: InputOf<typeof listFixes>) {
    return this.reports.listFixes(session, params.owner, params.repo, params.id, query);
  }

  @ApiEndpoint(createFix)
  createFix(@CurrentPerson() { session }: Person, @Input() { params, body }: InputOf<typeof createFix>) {
    return this.reports.createFix(session, params.owner, params.repo, params.id, fixRequest(body));
  }

  @ApiEndpoint(getFix)
  getFix(@CurrentPerson() { session }: Person, @Input() { params }: InputOf<typeof getFix>) {
    return this.reports.getFix(session, params.owner, params.repo, params.id, params.fixId);
  }
}
