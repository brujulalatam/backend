import type { ProjectReport, ReportFix } from '@/types';

/** A fix with the report it fixes, which is where the findings are. */
export interface FixWithReport {
  fix: ReportFix;
  report: ProjectReport;
}

export interface Saved {
  status: 'saved';
}
