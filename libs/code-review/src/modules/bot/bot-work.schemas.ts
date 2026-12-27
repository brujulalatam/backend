import { doc } from '@brujula/http';
import { z } from 'zod';
import type { FixWithReport } from '@/modules/bot/bot-work.interfaces';
import { fixId, FixSchema, reportId, ReportSchema } from '@/modules/shared/schemas';

export const ReportIdParams = z.object({ id: reportId });
export const FixIdParams = z.object({ id: fixId });

/** What identifies the report is checked; the rest is kept exactly as sent, because its hash goes to Stellar. */
export const SaveReportBody = z.strictObject({
  report: ReportSchema.pick({ id: true, owner: true, repo: true, branch: true, status: true })
    .loose()
    .meta({ id: 'SavedReport', description: 'The whole report, as `Report`. What it says is kept exactly as it comes.' }),
  ledgerKey: doc(z.string().regex(/^[0-9a-f]{64}$/).optional(), 'The key of its record on Stellar.', 'c0ffee'.padEnd(64, '0')),
});

export const SaveFixBody = z.strictObject({
  fix: FixSchema.pick({ id: true, reportId: true, owner: true, repo: true, status: true, pull: true, outcomes: true })
    .loose()
    .meta({ id: 'SavedFix', description: 'The whole fix, as `Fix`.' }),
});

export const SavedSchema = z.object({ status: doc(z.literal('saved'), 'It was saved.') });

export const FixWithReportSchema = z.object({ fix: FixSchema, report: ReportSchema }) satisfies z.ZodType<FixWithReport>;
