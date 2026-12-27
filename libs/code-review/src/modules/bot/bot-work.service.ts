import { Injectable } from '@nestjs/common';
import { ApiError } from '@brujula/http';
import type { FixWithReport, Saved } from '@/modules/bot/bot-work.interfaces';
import { FixesStore } from '@/reports/fixes.store';
import { ReportsStore } from '@/reports/reports.store';
import type { ProjectReport, ReportFix } from '@/types';

@Injectable()
export class BotWorkService {
  constructor(
    private readonly reports: ReportsStore,
    private readonly fixes: FixesStore,
  ) {}

  async report(id: string): Promise<ProjectReport> {
    const stored = await this.reports.get(id);
    if (!stored) throw new ApiError('report_not_found');
    return stored.report;
  }

  async saveReport(id: string, report: ProjectReport, ledgerKey: string | null): Promise<Saved> {
    if (report.id !== id) throw new ApiError('id_mismatch');
    const outcome = await this.reports.save(report, ledgerKey);
    if (outcome === 'not-found') throw new ApiError('report_not_found');
    if (outcome === 'finished') throw new ApiError('report_finished');
    if (outcome === 'mismatch') throw new ApiError('repository_mismatch');
    return { status: 'saved' };
  }

  async fix(id: string): Promise<FixWithReport> {
    const stored = await this.fixes.get(id);
    if (!stored) throw new ApiError('fix_not_found');
    return { fix: stored.fix, report: await this.report(stored.fix.reportId) };
  }

  async saveFix(id: string, fix: ReportFix): Promise<Saved> {
    if (fix.id !== id) throw new ApiError('id_mismatch');
    const outcome = await this.fixes.save(fix);
    if (outcome === 'not-found') throw new ApiError('fix_not_found');
    if (outcome === 'finished') throw new ApiError('fix_finished');
    if (outcome === 'mismatch') throw new ApiError('repository_mismatch');
    return { status: 'saved' };
  }
}
