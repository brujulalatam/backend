import type { AnchorCheck, Language, ProjectReport, ReportFix } from '@/types';

/** A report with what happened to it afterwards. */
export interface ReportView {
  report: ProjectReport;
  /** Whether it still says what was recorded on Stellar when it was written. */
  anchor: AnchorCheck;
  fixes: ReportFix[];
}

export interface NewReportRequest {
  branch: string;
  language: Language;
}
