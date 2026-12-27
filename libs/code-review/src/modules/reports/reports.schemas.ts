import { doc, pageSchema } from '@brujula/http';
import { z } from 'zod';
import type { ReportView } from '@/modules/reports/reports.interfaces';
import { fixId, FixSchema, language, ReportParams, ReportSchema } from '@/modules/shared/schemas';

export const ReportsPage = pageSchema(ReportSchema).meta({ id: 'ReportsPage' });

export const ReportViewSchema = z
  .object({
    report: ReportSchema,
    anchor: doc(
      z.enum(['verified', 'mismatch', 'unrecorded']).nullable(),
      'Whether it still says what was recorded on Stellar when it was written. Null while it is not known.',
      'verified',
    ),
    fixes: doc(z.array(FixSchema), 'What was asked to be fixed, newest first.'),
  })
  .meta({ id: 'ReportView' }) satisfies z.ZodType<ReportView>;

export const NewReportBody = z.strictObject({
  branch: doc(z.string().min(1).max(255), 'The branch to read.', 'main'),
  language: language.optional().meta({ description: 'The language to write it in. Without it, the one of `Accept-Language`.', example: 'es' }),
});

export const FixesPage = pageSchema(FixSchema).meta({ id: 'FixesPage' });
export const FixParams = ReportParams.extend({ fixId });

/** A pick comes from what Lyzard said about one finding, so it needs that finding and the fix that said it. */
export const NewFixBody = z
  .strictObject({
    findingId: doc(z.string().min(1).max(100).optional(), 'The finding to fix. Without it, every one nothing covers yet.', 'f1'),
    option: doc(z.number().int().min(1).max(3).optional(), 'One of the options Lyzard gave for the finding.', 1),
    apply: doc(z.literal(true).optional(), 'Commit the change Lyzard prepared, as it is.', true),
    fromFix: fixId.optional().meta({ description: 'The fix whose options or change were read. Needed with `option` and `apply`.', example: '20261221000500000-123456' }),
  })
  .refine(
    ({ findingId, option, apply, fromFix }) => {
      const picks = [option, apply].filter((pick) => pick !== undefined).length;
      return picks === 0 ? fromFix === undefined : picks === 1 && findingId !== undefined && fromFix !== undefined;
    },
    { message: '`option` or `apply`, only one of them, with `findingId` and `fromFix`' },
  );
